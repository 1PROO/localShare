'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const {
  TwinSyncDatabase,
  verifyPin,
  hashPin,
  generateRecoveryCode,
  hashRecoveryCode,
  verifyRecoveryCode,
  hashSecurityAnswerSha256,
  verifySecurityAnswerFlexible
} = require('./database');
const { MeshNetwork } = require('./meshNetwork');
const {
  SandboxManager,
  guessMime,
  normalizeRelPath,
  safeJoin,
  sanitizeNodeForPublic,
  sanitizeFileName
} = require('./sandboxManager');
const { MobileServer } = require('./mobileServer');
const {
  checkWindowsNetworkHealth,
  fixWindowsNetworkHealth,
  findCachedInstaller,
  importInstallerFile
} = require('./networkHealth');
const { version: APP_VERSION } = require('./package.json');

function resolveVaultPaths() {
  const customDir = process.env.TWINSYNC_VAULT_DIR || process.env.WORKMESH_VAULT_DIR;
  const isProdWin = process.platform === 'win32' && !customDir;
  const vaultRoot = isProdWin
    ? 'C:\\ProgramData\\TwinSync_Vault'
    : (customDir
        ? path.resolve(customDir)
        : path.join(os.homedir(), '.twinsync_vault'));

  return {
    vaultRoot,
    filesDir: path.join(vaultRoot, 'files'),
    trashDir: path.join(vaultRoot, '.trash'),
    chatBlobsDir: path.join(vaultRoot, '.chat_blobs'),
    metaDir: path.join(vaultRoot, '.meta'),
    stagingDir: path.join(vaultRoot, '.meta', 'staging'),
    installersDir: path.join(vaultRoot, '.installers')
  };
}

function applyHiddenSystemAttribWin(targetPath) {
  if (process.platform !== 'win32') return;
  try {
    execFile('attrib', ['+h', '+s', targetPath], { windowsHide: true }, () => {});
  } catch (_) {}
}

function ensureVaultPaths(vaultPaths) {
  fs.mkdirSync(vaultPaths.vaultRoot, { recursive: true });
  fs.mkdirSync(vaultPaths.filesDir, { recursive: true });
  fs.mkdirSync(vaultPaths.trashDir, { recursive: true });
  fs.mkdirSync(vaultPaths.chatBlobsDir, { recursive: true });
  fs.mkdirSync(vaultPaths.metaDir, { recursive: true });
  fs.mkdirSync(vaultPaths.stagingDir, { recursive: true });
  if (vaultPaths.installersDir) {
    fs.mkdirSync(vaultPaths.installersDir, { recursive: true });
  }

  if (process.platform === 'win32') {
    if (!(process.env.TWINSYNC_VAULT_DIR || process.env.WORKMESH_VAULT_DIR)) {
      applyHiddenSystemAttribWin(vaultPaths.vaultRoot);
    }
    applyHiddenSystemAttribWin(vaultPaths.trashDir);
    applyHiddenSystemAttribWin(vaultPaths.chatBlobsDir);
    applyHiddenSystemAttribWin(vaultPaths.metaDir);
    if (vaultPaths.installersDir) {
      applyHiddenSystemAttribWin(vaultPaths.installersDir);
    }
  }
}

function sanitizeIdentityForDesktop(identity, opts = {}) {
  if (!identity) return null;
  const isHostAccount = opts.isHostAccount !== undefined ? Boolean(opts.isHostAccount) : true;
  const hostUuid = opts.hostUuid || identity.uuid;
  const displayName = identity.display_name || identity.name || '';
  const avatar = identity.avatar_data ?? identity.avatar ?? null;
  return {
    uuid: identity.uuid,
    display_name: displayName,
    name: identity.name || displayName,
    avatar_data: avatar,
    avatar,
    device_type: identity.device_type || 'desktop',
    is_host_account: isHostAccount,
    host_uuid: hostUuid,
    has_pin: Boolean(identity.pin_hash),
    onboarded: isHostAccount ? Boolean(identity.onboarded) : true,
    onboarding_done: isHostAccount ? Boolean(identity.onboarded) : true,
    master_recovery_key: isHostAccount ? (identity.master_recovery_key || '') : '',
    security_question: identity.security_question || '',
    created_at: identity.created_at,
    updated_at: identity.updated_at
  };
}

function sanitizePeersForDesktop(peers) {
  return (peers || []).map((p) => ({
    uuid: p.uuid,
    display_name: p.display_name || p.name || '',
    name: p.name || p.display_name || '',
    avatar_data: p.avatar_data || p.avatar || null,
    avatar: p.avatar || p.avatar_data || null,
    device_type: p.device_type || 'desktop',
    has_pin: Boolean(p.pin_hash),
    gateway_uuid: p.gateway_uuid || null,
    ip: p.ip || '',
    ws_port: p.ws_port || 0,
    status: p.status || 'offline',
    last_seen: p.last_seen || 0,
    security_question: p.security_question || ''
  }));
}

function wrapIpcHandler(fn) {
  return async (_event, ...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'ERROR',
        error: err?.message || 'Unknown error',
        message: err?.message || 'Unknown error',
        blockingAncestor: err?.blockingAncestor || null,
        editors: err?.editors || []
      };
    }
  };
}

if (process.versions && process.versions.electron) {
  const {
    app,
    BrowserWindow,
    ipcMain,
    dialog,
    Tray,
    Menu,
    Notification,
    nativeImage
  } = require('electron');

  const isWindows7 =
    process.platform === 'win32' &&
    typeof os.release === 'function' &&
    /^6\.1(\.|$)/.test(os.release());

  if (isWindows7) {
    app.disableHardwareAcceleration();
  }

  const gotSingleInstanceLock = app.requestSingleInstanceLock();
  if (!gotSingleInstanceLock) {
    app.quit();
  } else {
    app.setAppUserModelId('com.twinsync.pro');

    const startHidden = process.argv.includes('--hidden');
    let mainWindow = null;
    let tray = null;
    let lastBalloonChatId = null;
    let isQuitting = false;
    let db = null;
    let meshNetwork = null;
    let sandboxManager = null;
    let mobileServer = null;
    let vaultPaths = null;
    const unlockedSet = new Set();
    let activeDesktopAccountUuid = null;
    let desktopAuthLoggedOut = false;
    let pendingDesktopRegisteredUuid = null;

    const getActiveActorUuid = () => {
      if (!db || desktopAuthLoggedOut) return '';
      const hostId = db.getIdentity();
      if (!hostId) return '';
      if (activeDesktopAccountUuid && activeDesktopAccountUuid !== hostId.uuid) {
        const peer = db.getPeer(activeDesktopAccountUuid);
        if (peer) return peer.uuid;
      }
      return hostId.uuid;
    };

    const getActiveActorRecord = () => {
      const hostId = db.ensureIdentity();
      if (activeDesktopAccountUuid && activeDesktopAccountUuid !== hostId.uuid) {
        const peer = db.getPeer(activeDesktopAccountUuid);
        if (peer) {
          return { record: peer, isHostAccount: false, hostUuid: hostId.uuid };
        }
      }
      return { record: hostId, isHostAccount: true, hostUuid: hostId.uuid };
    };

    const buildPeersForDesktopActor = (actorUuid) => {
      if (!db || !actorUuid) return [];
      const hostId = db.getIdentity();
      const rawPeers = db.getPeers({ includeSelf: true }) || [];
      const peers = [];
      let hostIncluded = false;
      for (const p of rawPeers) {
        if (p.uuid === actorUuid) continue;
        if (!(p.display_name || p.name)) continue;
        if (hostId && p.uuid === hostId.uuid) hostIncluded = true;
        const isHost = Boolean(hostId && p.uuid === hostId.uuid);
        const isLive = isHost || (
          meshNetwork && typeof meshNetwork._isPeerLiveOnline === 'function'
            ? meshNetwork._isPeerLiveOnline(p.uuid)
            : Boolean(meshNetwork?.peerSockets?.has(p.uuid))
        );
        peers.push({
          ...p,
          status: isLive ? 'online' : (p.status || 'offline'),
          last_seen: isLive ? Date.now() : (p.last_seen || 0)
        });
      }
      if (hostId && actorUuid !== hostId.uuid && !hostIncluded) {
        peers.unshift({
          ...hostId,
          device_type: 'desktop',
          status: 'online',
          last_seen: Date.now()
        });
      }
      return sanitizePeersForDesktop(peers);
    };

    const buildDesktopBootstrapPayload = () => {
      const hostId = db.ensureIdentity();
      const { record, isHostAccount } = getActiveActorRecord();
      return {
        ok: true,
        desktopAuth: {
          loggedOut: Boolean(desktopAuthLoggedOut),
          isHostAccount,
          hostUuid: hostId.uuid,
          activeAccountUuid: desktopAuthLoggedOut ? null : record.uuid
        },
        identity: desktopAuthLoggedOut
          ? null
          : sanitizeIdentityForDesktop(record, { isHostAccount, hostUuid: hostId.uuid }),
        masterRecoveryKey: desktopAuthLoggedOut
          ? ''
          : (isHostAccount ? (hostId.master_recovery_key || '') : ''),
        peers: desktopAuthLoggedOut ? [] : buildPeersForDesktopActor(record.uuid),
        conversations: desktopAuthLoggedOut ? [] : db.getConversations(record.uuid),
        settings: db.getAllSettings(),
        presenceMap: desktopAuthLoggedOut ? {} : meshNetwork.getAllFilePresence(),
        openSessions: desktopAuthLoggedOut ? [] : sandboxManager.getOpenSessions(),
        status: meshNetwork.getStatus()
      };
    };

    const switchDesktopAccount = async (targetUuid) => {
      const hostId = db.ensureIdentity();
      const previousUuid = desktopAuthLoggedOut ? null : activeDesktopAccountUuid;
      unlockedSet.clear();
      if (sandboxManager) {
        await sandboxManager.cleanupAll();
      }
      if (previousUuid && previousUuid !== hostId.uuid && previousUuid !== targetUuid) {
        meshNetwork.unregisterHostedPeer(previousUuid);
      }
      activeDesktopAccountUuid = targetUuid;
      desktopAuthLoggedOut = false;
      pendingDesktopRegisteredUuid = null;
      db.setSetting('desktop_active_account_uuid', targetUuid);
      db.setSetting('desktop_logged_out', false);
      if (targetUuid !== hostId.uuid && targetUuid !== previousUuid) {
        meshNetwork.registerHostedPeer(targetUuid);
      }
      sendToRenderer('peers:changed', buildPeersForDesktopActor(targetUuid));
      sendToRenderer('conversations:changed', {});
      return buildDesktopBootstrapPayload();
    };

    const showAndFocusMainWindow = () => {
      if (!mainWindow) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    };

    const sendToRenderer = (channel, payload) => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
        mainWindow.webContents.send(channel, payload);
      }
    };

    const broadcastUiEvent = (channel, payload) => {
      if (channel === 'peers:changed' && meshNetwork && typeof meshNetwork.emit === 'function') {
        meshNetwork.emit('peers:changed', db ? db.getPeers() : (payload || []));
        return;
      }
      sendToRenderer(channel, payload);
    };

    const updateTrayMenu = () => {
      if (!tray) return;
      const peers = db ? db.getPeers() : [];
      const onlineCount = peers.filter((p) => p.status === 'online').length;
      const soundMuted = db ? Boolean(db.getSetting('sound_muted', false)) : false;
      const isAr = db ? db.getSetting('lang', 'ar') === 'ar' : true;

      const template = [
        {
          label: isAr ? 'فتح TwinSync Pro' : 'Open TwinSync Pro',
          click: () => showAndFocusMainWindow()
        },
        {
          label: isAr ? `الأجهزة المتصلة: ${onlineCount}` : `Online Peers: ${onlineCount}`,
          enabled: false
        },
        {
          label: isAr ? 'ربط الهاتف (QR)' : 'Link Mobile',
          click: () => {
            showAndFocusMainWindow();
            sendToRenderer('ui:open-mobile-link', {});
          }
        },
        {
          label: isAr
            ? (soundMuted ? 'تفعيل صوت الإشعارات' : 'كتم الإشعارات')
            : (soundMuted ? 'Unmute Notifications' : 'Mute Notifications'),
          type: 'checkbox',
          checked: soundMuted,
          click: () => {
            if (!db) return;
            const nextMuted = !Boolean(db.getSetting('sound_muted', false));
            db.setSetting('sound_muted', nextMuted);
            updateTrayMenu();
          }
        },
        { type: 'separator' },
        {
          label: isAr ? 'خروج نهائي' : 'Quit Completely',
          click: () => {
            isQuitting = true;
            app.quit();
          }
        }
      ];

      tray.setContextMenu(Menu.buildFromTemplate(template));
    };

    const createTray = () => {
      const trayIconPath = path.join(__dirname, 'assets', 'tray-icon.png');
      let img = nativeImage.createFromPath(trayIconPath);
      if (img.isEmpty()) {
        img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png'));
      }
      tray = new Tray(img);
      tray.setToolTip('TwinSync Pro');
      tray.on('click', () => showAndFocusMainWindow());
      tray.on('double-click', () => showAndFocusMainWindow());
      tray.on('balloon-click', () => {
        showAndFocusMainWindow();
        if (lastBalloonChatId) {
          sendToRenderer('ui:open-chat', { chatId: lastBalloonChatId });
        }
      });
      updateTrayMenu();
    };

    const createMainWindow = () => {
      const iconPath = path.join(
        __dirname,
        'assets',
        process.platform === 'win32' ? 'icon.ico' : 'icon.png'
      );

      Menu.setApplicationMenu(null);

      mainWindow = new BrowserWindow({
        width: 1280,
        height: 820,
        minWidth: 940,
        minHeight: 620,
        show: !startHidden,
        autoHideMenuBar: true,
        icon: iconPath,
        title: 'TwinSync Pro',
        webPreferences: {
          preload: path.join(__dirname, 'preload.js'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false
        }
      });

      mainWindow.setMenuBarVisibility(false);
      mainWindow.removeMenu();

      if (process.env.TWINSYNC_DEV === '1' || process.env.WORKMESH_DEV === '1') {
        mainWindow.loadURL('http://localhost:5173');
      } else {
        mainWindow.loadFile(path.join(__dirname, 'dist-renderer', 'index.html'));
      }

      mainWindow.on('close', (event) => {
        if (!isQuitting) {
          event.preventDefault();
          mainWindow.hide();
        }
      });
    };

    const notifyIncomingMessage = (msg) => {
      if (!msg || !db || desktopAuthLoggedOut) return;
      const actorUuid = getActiveActorUuid();
      if (!actorUuid || msg.sender_uuid === actorUuid) return;
      if (!msg.conversation_id || !db.isConversationMember(msg.conversation_id, actorUuid)) return;

      const soundMuted = Boolean(db.getSetting('sound_muted', false));
      if (!soundMuted) {
        sendToRenderer('ui:play-sound', { messageId: msg.id });
      }

      const windowHiddenOrUnfocused =
        !mainWindow || !mainWindow.isVisible() || !mainWindow.isFocused();
      if (!windowHiddenOrUnfocused) return;

      const title = msg.sender_name || 'TwinSync Pro';
      let body = msg.body || '';
      if (!body) {
        if (msg.type === 'voice') body = '🎤 Voice Note';
        else if (msg.type === 'vault_link') body = `🔗 ${msg.vault_link_path || 'Vault Item'}`;
        else if (msg.attachment?.originalName || msg.attachment?.fileName) {
          body = `📎 ${msg.attachment.originalName || msg.attachment.fileName}`;
        } else {
          body = 'New message';
        }
      }

      const iconPath = path.join(__dirname, 'assets', 'icon.png');
      if (!isWindows7 && Notification.isSupported()) {
        const notif = new Notification({
          title,
          body: body.slice(0, 140),
          icon: iconPath,
          silent: soundMuted
        });
        notif.on('click', () => {
          showAndFocusMainWindow();
          sendToRenderer('ui:open-chat', { chatId: msg.conversation_id });
        });
        notif.show();
      } else if (tray && process.platform === 'win32') {
        try {
          lastBalloonChatId = msg.conversation_id;
          tray.displayBalloon({
            iconType: 'info',
            title,
            content: body.slice(0, 140)
          });
        } catch (_) {}
      }
    };

    const registerIpcHandlers = () => {
      const getMyUuid = () => getActiveActorUuid();

      // Identity, Settings, Audit & Peers
      ipcMain.handle('app:getBootstrap', wrapIpcHandler(() => {
        return buildDesktopBootstrapPayload();
      }));

      ipcMain.handle('app:completeOnboarding', wrapIpcHandler((payload) => {
        const updated = db.completeOnboarding(payload || {});
        meshNetwork.broadcastProfileUpdate();
        return {
          ok: true,
          identity: sanitizeIdentityForDesktop(updated, { isHostAccount: true, hostUuid: updated.uuid })
        };
      }));

      ipcMain.handle('app:updateProfile', wrapIpcHandler((payload) => {
        if (desktopAuthLoggedOut) {
          return { ok: false, code: 'UNAUTHORIZED', error: 'Not signed in' };
        }
        const { record, isHostAccount, hostUuid } = getActiveActorRecord();
        if (isHostAccount) {
          const updated = db.updateProfile(payload || {});
          meshNetwork.broadcastProfileUpdate();
          return {
            ok: true,
            identity: sanitizeIdentityForDesktop(updated, { isHostAccount: true, hostUuid })
          };
        }
        if (record.device_type === 'mobile') {
          const cleanName = payload?.displayName ?? payload?.display_name ?? payload?.name;
          const nextDisplayName =
            cleanName !== undefined
              ? String(cleanName).trim()
              : (record.display_name || record.name || '');
          const hasAvatar =
            payload?.avatarData !== undefined ||
            payload?.avatar_data !== undefined ||
            payload?.avatar !== undefined;
          const nextAvatar = hasAvatar
            ? (payload?.avatarData ?? payload?.avatar_data ?? payload?.avatar ?? null)
            : (record.avatar_data ?? record.avatar ?? null);
          const updated = db.upsertPeer({
            uuid: record.uuid,
            display_name: nextDisplayName,
            name: nextDisplayName,
            avatar_data: nextAvatar,
            avatar: nextAvatar,
            updated_at: Math.max(Date.now(), (record.updated_at || 0) + 1)
          });
          if (typeof meshNetwork.broadcastPeerSync === 'function') {
            meshNetwork.broadcastPeerSync(updated);
          }
          broadcastUiEvent('peers:changed');
          return {
            ok: true,
            identity: sanitizeIdentityForDesktop(updated, { isHostAccount: false, hostUuid })
          };
        }
        return {
          ok: false,
          code: 'FORBIDDEN',
          error: 'Remote desktop profile must be edited on its primary PC'
        };
      }));

      ipcMain.handle('app:updateSecurityQA', wrapIpcHandler((payload) => {
        if (desktopAuthLoggedOut) {
          return { ok: false, code: 'UNAUTHORIZED', error: 'Not signed in' };
        }
        const { isHostAccount, hostUuid } = getActiveActorRecord();
        if (!isHostAccount) {
          return {
            ok: false,
            code: 'FORBIDDEN',
            error: 'Security Q&A can only be updated on the host PC account'
          };
        }
        const updated = db.updateSecurityQA(payload || {});
        meshNetwork.broadcastProfileUpdate();
        return {
          ok: true,
          identity: sanitizeIdentityForDesktop(updated, { isHostAccount: true, hostUuid })
        };
      }));

      ipcMain.handle('app:updateAccountPin', wrapIpcHandler((pin) => {
        if (desktopAuthLoggedOut) {
          return { ok: false, code: 'UNAUTHORIZED', error: 'Not signed in' };
        }
        const { record, isHostAccount, hostUuid } = getActiveActorRecord();
        if (isHostAccount) {
          const updated = db.updateLocalPin(pin);
          meshNetwork.broadcastProfileUpdate();
          return {
            ok: true,
            identity: sanitizeIdentityForDesktop(updated, { isHostAccount: true, hostUuid })
          };
        }
        if (record.device_type === 'mobile') {
          const cleanPin = String(pin ?? '').trim();
          if (!/^\d{4,6}$/.test(cleanPin)) {
            return { ok: false, error: 'PIN must be 4 to 6 numeric digits' };
          }
          const updated = db.updatePeerPin(record.uuid, hashPin(cleanPin));
          if (typeof meshNetwork.broadcastPeerSync === 'function') {
            meshNetwork.broadcastPeerSync(updated);
          }
          return {
            ok: true,
            identity: sanitizeIdentityForDesktop(updated, { isHostAccount: false, hostUuid })
          };
        }
        return {
          ok: false,
          code: 'FORBIDDEN',
          error: 'PC PIN must be changed on its primary PC'
        };
      }));

      ipcMain.handle('app:setSetting', wrapIpcHandler((key, value) => {
        db.setSetting(key, value);
        if (key === 'sound_muted' || key === 'lang') {
          updateTrayMenu();
        }
        return { ok: true, key, value };
      }));

      ipcMain.handle('app:getAuditLogs', wrapIpcHandler((filter) => {
        const logs = db.getAuditLogs(filter || {});
        return { ok: true, logs };
      }));

      ipcMain.handle('app:getPeers', wrapIpcHandler(() => {
        return buildPeersForDesktopActor(getActiveActorUuid());
      }));

      ipcMain.handle('app:getNetworkInfo', wrapIpcHandler(() => {
        return {
          ok: true,
          ...meshNetwork.getNetworkDiscoveryInfo()
        };
      }));

      ipcMain.handle('app:refreshDiscovery', wrapIpcHandler(async () => {
        meshNetwork.sendDiscoveryNow();
        await meshNetwork.refreshTailscalePeers({ forceProbe: true });
        return {
          ok: true,
          ...meshNetwork.getNetworkDiscoveryInfo(),
          peers: buildPeersForDesktopActor(getActiveActorUuid())
        };
      }));

      ipcMain.handle('app:connectManualPeer', wrapIpcHandler(async (address) => {
        const result = await meshNetwork.connectManualPeer(address);
        return {
          ...result,
          peers: buildPeersForDesktopActor(getActiveActorUuid())
        };
      }));

      ipcMain.handle('app:removeManualPeer', wrapIpcHandler((address) => {
        return meshNetwork.removeManualPeer(address);
      }));

      ipcMain.handle('app:checkNetworkHealth', wrapIpcHandler(async () => {
        return checkWindowsNetworkHealth({ exePath: process.execPath });
      }));

      ipcMain.handle('app:fixNetworkHealth', wrapIpcHandler(async () => {
        const health = await fixWindowsNetworkHealth({ exePath: process.execPath });
        if (meshNetwork && typeof meshNetwork.sendDiscoveryNow === 'function') {
          meshNetwork.sendDiscoveryNow();
        }
        return health;
      }));

      ipcMain.handle('app:getInstallerInfo', wrapIpcHandler(() => {
        const info = findCachedInstaller(vaultPaths, APP_VERSION);
        return {
          ok: true,
          available: Boolean(info.available),
          fileName: info.fileName || '',
          size: Number(info.size || 0),
          version: info.version || APP_VERSION
        };
      }));

      ipcMain.handle('app:importInstallerExe', wrapIpcHandler(async () => {
        const res = await dialog.showOpenDialog(mainWindow, {
          properties: ['openFile'],
          filters: [{ name: 'Windows Installer (.exe)', extensions: ['exe'] }]
        });
        if (res.canceled || !res.filePaths?.length) {
          return { ok: false, canceled: true };
        }
        const info = importInstallerFile(res.filePaths[0], vaultPaths, APP_VERSION);
        return {
          ok: true,
          available: Boolean(info.available),
          fileName: info.fileName || '',
          size: Number(info.size || 0),
          version: info.version || APP_VERSION
        };
      }));

      ipcMain.handle('app:removeOfflinePeer', wrapIpcHandler((uuid) => {
        const targetUuid = String(uuid || '').trim();
        if (!targetUuid) {
          return { ok: false, error: 'Peer uuid is required' };
        }
        const identity = db.getIdentity();
        if (identity && targetUuid === identity.uuid) {
          return { ok: false, error: 'Cannot remove local identity' };
        }
        if (meshNetwork && typeof meshNetwork._isPeerLiveOnline === 'function' && meshNetwork._isPeerLiveOnline(targetUuid)) {
          return { ok: false, code: 'PEER_ONLINE', error: 'Cannot remove an online peer' };
        }
        const existing = db.getPeer(targetUuid);
        if (existing && existing.status === 'online' && meshNetwork?.peerSockets?.has(targetUuid)) {
          return { ok: false, code: 'PEER_ONLINE', error: 'Cannot remove an online peer' };
        }
        db.deletePeer(targetUuid);
        const sanitized = buildPeersForDesktopActor(getActiveActorUuid());
        broadcastUiEvent('peers:changed', sanitized);
        return { ok: true, peers: sanitized };
      }));

      // Desktop Multi-Account Auth
      ipcMain.handle('desktop:getAccounts', wrapIpcHandler(() => {
        const hostId = db.ensureIdentity();
        const rawAccounts = db.getAllAccounts();
        const accounts = rawAccounts.map((acc) => {
          const deviceType = acc.device_type || 'desktop';
          const isHost = acc.uuid === hostId.uuid;
          const isOnline = isHost || (
            meshNetwork && typeof meshNetwork._isPeerLiveOnline === 'function'
              ? meshNetwork._isPeerLiveOnline(acc.uuid)
              : Boolean(meshNetwork?.peerSockets?.has(acc.uuid))
          );
          return {
            uuid: acc.uuid,
            display_name: acc.display_name || acc.name || '',
            name: acc.name || acc.display_name || '',
            avatar_data: acc.avatar_data ?? acc.avatar ?? null,
            avatar: acc.avatar ?? acc.avatar_data ?? null,
            device_type: deviceType,
            is_host: isHost,
            status: isOnline ? 'online' : (acc.status || 'offline'),
            has_pin: Boolean(acc.has_pin),
            security_question: deviceType === 'mobile' ? (acc.security_question || '') : '',
            last_seen: isOnline ? Date.now() : (acc.last_seen || 0)
          };
        });
        return { ok: true, hostUuid: hostId.uuid, accounts };
      }));

      ipcMain.handle('desktop:login', wrapIpcHandler(async (uuid, pin) => {
        const targetUuid = String(uuid || '').trim();
        if (!targetUuid) {
          return { ok: false, error: 'Account uuid is required' };
        }
        const hostId = db.ensureIdentity();
        const isHost = targetUuid === hostId.uuid;
        const record = isHost ? hostId : db.getPeer(targetUuid);
        if (!record) {
          return { ok: false, code: 'NOT_FOUND', error: 'Account not found' };
        }
        if (isHost && !hostId.pin_hash) {
          const bootstrap = await switchDesktopAccount(hostId.uuid);
          return { ok: true, identity: bootstrap.identity, bootstrap };
        }
        if (!record.pin_hash) {
          return { ok: false, code: 'PIN_NOT_SET', error: 'Account PIN is not configured' };
        }
        if (!verifyPin(pin, record.pin_hash)) {
          return { ok: false, code: 'INVALID_PIN', error: 'Invalid PIN' };
        }
        const bootstrap = await switchDesktopAccount(record.uuid);
        return { ok: true, identity: bootstrap.identity, bootstrap };
      }));

      ipcMain.handle('desktop:register', wrapIpcHandler(async (payload, opts) => {
        const { name, displayName, avatar, avatarData, pin, securityQuestion, securityAnswer } =
          payload || {};
        const cleanName = String(name ?? displayName ?? '').trim();
        const cleanPin = String(pin ?? '').trim();
        const cleanQuestion = String(securityQuestion ?? '').trim();
        const cleanAnswer = String(securityAnswer ?? '').trim();

        if (!cleanName) {
          return { ok: false, error: 'Display name is required' };
        }
        if (!/^\d{4,6}$/.test(cleanPin)) {
          return { ok: false, error: 'PIN must be 4 to 6 numeric digits' };
        }
        if (!cleanQuestion || !cleanAnswer) {
          return { ok: false, error: 'Security question and answer are required' };
        }

        const recoveryCode = generateRecoveryCode();
        const hostId = db.ensureIdentity();
        const peer = db.createStandalonePeer({
          name: cleanName,
          avatar: avatar !== undefined ? avatar : (avatarData ?? null),
          pinHash: hashPin(cleanPin),
          securityQuestion: cleanQuestion,
          securityAnswerHash: hashSecurityAnswerSha256(cleanAnswer),
          recoveryCodeHash: hashRecoveryCode(recoveryCode),
          gatewayUuid: hostId.uuid
        });

        if (typeof meshNetwork.broadcastPeerSync === 'function') {
          meshNetwork.broadcastPeerSync(peer);
        }

        if (opts?.deferActivate) {
          pendingDesktopRegisteredUuid = peer.uuid;
          return {
            ok: true,
            uuid: peer.uuid,
            recoveryCode,
            identity: sanitizeIdentityForDesktop(peer, { isHostAccount: false, hostUuid: hostId.uuid })
          };
        }

        const bootstrap = await switchDesktopAccount(peer.uuid);
        return {
          ok: true,
          uuid: peer.uuid,
          recoveryCode,
          identity: bootstrap.identity,
          bootstrap
        };
      }));

      ipcMain.handle('desktop:activateRegistered', wrapIpcHandler(async (uuid) => {
        const targetUuid = String(uuid || '').trim();
        if (!pendingDesktopRegisteredUuid || !targetUuid || targetUuid !== pendingDesktopRegisteredUuid) {
          return { ok: false, code: 'FORBIDDEN', error: 'No pending registered account to activate' };
        }
        pendingDesktopRegisteredUuid = null;
        const bootstrap = await switchDesktopAccount(targetUuid);
        return { ok: true, identity: bootstrap.identity, bootstrap };
      }));

      ipcMain.handle('desktop:getRecoveryInfo', wrapIpcHandler((uuid) => {
        const targetUuid = String(uuid || '');
        const hostId = db.getIdentity();
        if (hostId && targetUuid === hostId.uuid) {
          return { ok: false, error: 'PC PIN must be changed in PC Settings' };
        }
        const peer = db.getPeer(targetUuid);
        if (!peer) {
          return { ok: false, code: 'NOT_FOUND', error: 'Account not found' };
        }
        if ((peer.device_type || 'desktop') !== 'mobile') {
          return { ok: false, error: 'PC PIN must be changed in PC Settings' };
        }
        return {
          ok: true,
          uuid: peer.uuid,
          name: peer.display_name || peer.name || '',
          device_type: 'mobile',
          securityQuestion: peer.security_question || '',
          hasSecurityQA: Boolean(peer.security_answer_hash),
          hasRecoveryCode: Boolean(peer.recovery_code_hash)
        };
      }));

      ipcMain.handle('desktop:recoverPin', wrapIpcHandler(async (payload) => {
        const { uuid, method, answerOrCode, newPin } = payload || {};
        if (!uuid) {
          return { ok: false, error: 'uuid is required' };
        }
        const hostId = db.getIdentity();
        if (hostId && String(uuid) === hostId.uuid) {
          return { ok: false, error: 'PC PIN must be changed in PC Settings' };
        }
        const peer = db.getPeer(String(uuid));
        if (!peer) {
          return { ok: false, code: 'NOT_FOUND', error: 'Account not found' };
        }
        if ((peer.device_type || 'desktop') !== 'mobile') {
          return { ok: false, error: 'PC PIN must be changed in PC Settings' };
        }
        const cleanNewPin = String(newPin ?? '').trim();
        if (!/^\d{4,6}$/.test(cleanNewPin)) {
          return { ok: false, error: 'New PIN must be 4 to 6 numeric digits' };
        }

        let verified = false;
        if (method === 'security_qa') {
          verified = verifySecurityAnswerFlexible(
            answerOrCode,
            peer.security_answer_hash,
            peer.security_answer_salt
          );
        } else if (method === 'recovery_code') {
          verified = verifyRecoveryCode(answerOrCode, peer.recovery_code_hash);
        } else {
          return { ok: false, error: 'Invalid recovery method' };
        }

        if (!verified) {
          return { ok: false, code: 'INVALID_CREDENTIALS', error: 'Invalid recovery credentials' };
        }

        const updatedPeer = db.updatePeerPin(peer.uuid, hashPin(cleanNewPin));
        if (typeof meshNetwork.broadcastPeerSync === 'function') {
          meshNetwork.broadcastPeerSync(updatedPeer);
        }
        const bootstrap = await switchDesktopAccount(updatedPeer.uuid);
        return { ok: true, identity: bootstrap.identity, bootstrap };
      }));

      ipcMain.handle('desktop:logout', wrapIpcHandler(async () => {
        unlockedSet.clear();
        if (sandboxManager) {
          await sandboxManager.cleanupAll();
        }
        const hostId = db.getIdentity();
        if (activeDesktopAccountUuid && activeDesktopAccountUuid !== hostId?.uuid) {
          meshNetwork.unregisterHostedPeer(activeDesktopAccountUuid);
        }
        desktopAuthLoggedOut = true;
        activeDesktopAccountUuid = null;
        pendingDesktopRegisteredUuid = null;
        db.setSetting('desktop_logged_out', true);
        db.setSetting('desktop_active_account_uuid', null);
        return { ok: true };
      }));

      // Chat & Direct Attachments
      ipcMain.handle('chat:ensureDm', wrapIpcHandler((peerUuid) => {
        const conv = db.ensureDmConversation(getActiveActorUuid(), peerUuid);
        return { ok: true, conversation: conv };
      }));

      ipcMain.handle('chat:createGroup', wrapIpcHandler((payload) => {
        const conv = meshNetwork.createGroup({
          ...(payload || {}),
          creatorUuid: getActiveActorUuid()
        });
        return { ok: true, conversation: conv };
      }));

      ipcMain.handle('chat:getMessages', wrapIpcHandler((convId, opts) => {
        const messages = db.getMessages(convId, { ...(opts || {}), actorUuid: getActiveActorUuid() });
        return { ok: true, messages };
      }));

      ipcMain.handle('chat:sendMessage', wrapIpcHandler(async (payload) => {
        const nextPayload = { ...(payload || {}), actorUuid: getActiveActorUuid() };
        if (nextPayload.type === 'voice' && nextPayload.voiceDataUrl) {
          const commaIdx = nextPayload.voiceDataUrl.indexOf(',');
          const rawB64 = commaIdx !== -1
            ? nextPayload.voiceDataUrl.slice(commaIdx + 1)
            : nextPayload.voiceDataUrl;
          const mimeMatch = /^data:([^;]+);base64,/i.exec(nextPayload.voiceDataUrl);
          const mime = mimeMatch ? mimeMatch[1] : 'audio/webm';
          const ext = mime.includes('ogg') ? 'ogg' : (mime.includes('mp4') ? 'm4a' : 'webm');
          const att = await sandboxManager.saveBufferAsChatBlob({
            buffer: Buffer.from(rawB64, 'base64'),
            fileName: `voice_${Date.now()}.${ext}`,
            mime
          });
          att.durationMs = nextPayload.durationMs || 0;
          nextPayload.attachment = att;
          delete nextPayload.voiceDataUrl;
        }
        if (!nextPayload.attachment && Array.isArray(nextPayload.attachments) && nextPayload.attachments.length > 0) {
          nextPayload.attachment = nextPayload.attachments[0];
        }
        if (nextPayload.vaultLink && !nextPayload.vault_link_path) {
          nextPayload.vault_link_path = nextPayload.vaultLink.relPath || nextPayload.vaultLink.rel_path;
          nextPayload.vault_link_is_dir = Boolean(nextPayload.vaultLink.isDir ?? nextPayload.vaultLink.is_dir);
        }
        const message = meshNetwork.sendChatMessage(nextPayload);
        return { ok: true, message };
      }));

      ipcMain.handle('chat:editMessage', wrapIpcHandler((id, body) => {
        const message = meshNetwork.editChatMessage(id, body, getActiveActorUuid());
        return { ok: true, message };
      }));

      ipcMain.handle('chat:deleteMessage', wrapIpcHandler((id) => {
        const message = meshNetwork.deleteChatMessage(id, getActiveActorUuid());
        return { ok: true, message };
      }));

      ipcMain.handle('chat:toggleReaction', wrapIpcHandler((id, emoji) => {
        const res = meshNetwork.toggleReaction(id, emoji, getActiveActorUuid());
        return { ok: true, ...res };
      }));

      ipcMain.handle('chat:sendTyping', wrapIpcHandler((convId, isTyping) => {
        meshNetwork.sendTyping(convId, Boolean(isTyping), getActiveActorUuid());
        return { ok: true };
      }));

      ipcMain.handle('chat:markRead', wrapIpcHandler((convId) => {
        const readIds = meshNetwork.markConversationRead(convId, getActiveActorUuid());
        return { ok: true, readIds };
      }));

      const assertConvMember = (convId) => {
        const actorUuid = getActiveActorUuid();
        if (!actorUuid || !convId || !db.isConversationMember(convId, actorUuid)) {
          return { actorUuid: null, forbidden: { ok: false, code: 'FORBIDDEN', error: 'Not a member' } };
        }
        return { actorUuid, forbidden: null };
      };

      ipcMain.handle('chat:setPinned', wrapIpcHandler((convId, isPinned) => {
        const { actorUuid, forbidden } = assertConvMember(convId);
        if (forbidden) return forbidden;
        const state = db.setConversationPinned(convId, actorUuid, Boolean(isPinned));
        sendToRenderer('conversations:changed', { conversationId: convId, memberUuids: [actorUuid] });
        return { ok: true, state };
      }));

      ipcMain.handle('chat:setArchived', wrapIpcHandler((convId, isArchived) => {
        const { actorUuid, forbidden } = assertConvMember(convId);
        if (forbidden) return forbidden;
        const state = db.setConversationArchived(convId, actorUuid, Boolean(isArchived));
        sendToRenderer('conversations:changed', { conversationId: convId, memberUuids: [actorUuid] });
        return { ok: true, state };
      }));

      ipcMain.handle('chat:setUnread', wrapIpcHandler(async (convId, isUnread) => {
        const { actorUuid, forbidden } = assertConvMember(convId);
        if (forbidden) return forbidden;
        const nextUnread = Boolean(isUnread);
        if (!nextUnread) {
          await meshNetwork.markConversationRead(convId, actorUuid);
        }
        const state = db.setConversationManualUnread(convId, actorUuid, nextUnread);
        sendToRenderer('conversations:changed', { conversationId: convId, memberUuids: [actorUuid] });
        return { ok: true, state };
      }));

      ipcMain.handle('chat:clear', wrapIpcHandler((convId) => {
        const { actorUuid, forbidden } = assertConvMember(convId);
        if (forbidden) return forbidden;
        const state = db.clearConversationForUser(convId, actorUuid);
        sendToRenderer('conversations:changed', { conversationId: convId, memberUuids: [actorUuid] });
        return { ok: true, state };
      }));

      ipcMain.handle('chat:deleteConversation', wrapIpcHandler((convId) => {
        const { actorUuid, forbidden } = assertConvMember(convId);
        if (forbidden) return forbidden;
        const state = db.deleteConversationForUser(convId, actorUuid);
        sendToRenderer('conversations:changed', { conversationId: convId, memberUuids: [actorUuid] });
        return { ok: true, state };
      }));

      const sendOsPathsHelper = async (convId, osPaths, caption, replyToId) => {
        const list = Array.isArray(osPaths) ? osPaths.filter(Boolean) : [];
        if (list.length === 0) return { ok: false, error: 'No files selected' };
        const actorUuid = getActiveActorUuid();
        const sent = [];
        for (let i = 0; i < list.length; i++) {
          const att = await sandboxManager.prepareDirectChatAttachment(list[i]);
          const msgType = att.isFolder
            ? 'folder'
            : (String(att.mime || '').startsWith('image/') ? 'image' : 'file');
          const msg = meshNetwork.sendChatMessage({
            conversationId: convId,
            type: msgType,
            body: i === 0 ? (caption || '') : '',
            attachment: att,
            replyToId: i === 0 ? (replyToId || null) : null,
            actorUuid
          });
          sent.push(msg);
        }
        return { ok: true, messages: sent };
      };

      ipcMain.handle('chat:pickAndSendChatFiles', wrapIpcHandler(async (convId, caption, replyToId) => {
        const res = await dialog.showOpenDialog(mainWindow, {
          properties: ['openFile', 'multiSelections']
        });
        if (res.canceled || !res.filePaths?.length) {
          return { ok: false, canceled: true };
        }
        return sendOsPathsHelper(convId, res.filePaths, caption, replyToId);
      }));

      ipcMain.handle('chat:sendDroppedOsPathsToChat', wrapIpcHandler((convId, osPaths, caption, replyToId) => {
        return sendOsPathsHelper(convId, osPaths, caption, replyToId);
      }));

      ipcMain.handle('chat:checkVaultSharePermission', wrapIpcHandler((relPath) => {
        const acl = meshNetwork.computeEffectiveAcl(relPath, getMyUuid(), unlockedSet);
        return {
          ok: true,
          isProtected: acl.isProtected,
          canRead: acl.canRead,
          canWrite: acl.canWrite,
          role: acl.role,
          blockingAncestor: acl.blockingAncestor
        };
      }));

      ipcMain.handle('chat:shareVaultItemToChat', wrapIpcHandler(async (payload) => {
        const { conversationId, relPath, mode = 'deeplink', caption = '', replyToId = null } = payload || {};
        const normRel = normalizeRelPath(relPath);
        const actorUuid = getActiveActorUuid();

        if (mode === 'copy') {
          const att = await sandboxManager.prepareIndependentVaultCopyForChat(normRel, actorUuid, unlockedSet);
          if (!att.ok) return att;
          const msgType = att.isFolder
            ? 'folder'
            : (String(att.mime || '').startsWith('image/') ? 'image' : 'file');
          const message = meshNetwork.sendChatMessage({
            conversationId,
            type: msgType,
            body: caption,
            attachment: att,
            replyToId,
            actorUuid
          });
          return { ok: true, message };
        }

        const node = db.getVaultNode(normRel);
        if (!node) {
          return { ok: false, code: 'NOT_FOUND', error: 'Vault item not found' };
        }
        const message = meshNetwork.sendChatMessage({
          conversationId,
          type: 'vault_link',
          body: caption,
          vault_link_path: node.rel_path,
          vault_link_is_dir: Boolean(node.is_dir),
          replyToId,
          actorUuid
        });
        return { ok: true, message };
      }));

      ipcMain.handle('chat:openChatAttachment', wrapIpcHandler((att) => {
        return sandboxManager.openChatAttachment(att);
      }));

      ipcMain.handle('chat:openExtractedFolderEntry', wrapIpcHandler((sessionId, entryRelPath) => {
        return sandboxManager.openExtractedFolderEntry(sessionId, entryRelPath);
      }));

      ipcMain.handle('chat:saveChatAttachmentToPc', wrapIpcHandler(async (att) => {
        const defaultName = sanitizeFileName(att?.originalName || att?.fileName || 'download');
        const res = await dialog.showSaveDialog(mainWindow, {
          defaultPath: defaultName
        });
        if (res.canceled || !res.filePath) {
          return { ok: false, canceled: true };
        }
        return sandboxManager.saveChatAttachmentToDisk(att, res.filePath);
      }));

      ipcMain.handle('chat:saveChatAttachmentToVault', wrapIpcHandler((att, targetVaultFolder, conflictStrategy) => {
        return sandboxManager.saveChatAttachmentToVault(
          att,
          targetVaultFolder || '',
          conflictStrategy || 'prompt',
          getMyUuid(),
          unlockedSet
        );
      }));

      ipcMain.handle('chat:getBlobDataUrl', wrapIpcHandler(async (blobId, fileName) => {
        const safeBlob = sanitizeFileName(blobId);
        const safeFile = sanitizeFileName(fileName);
        if (typeof meshNetwork.ensureChatBlobAvailable === 'function') {
          await meshNetwork.ensureChatBlobAvailable(safeBlob, safeFile);
        }
        const blobFile = safeJoin(path.join(vaultPaths.chatBlobsDir, safeBlob), safeFile);
        if (!fs.existsSync(blobFile)) {
          return { ok: false, code: 'NOT_FOUND', error: 'Blob not found' };
        }
        const mime = guessMime(safeFile);
        const dataUrl = `data:${mime};base64,${fs.readFileSync(blobFile).toString('base64')}`;
        return { ok: true, dataUrl, mime };
      }));

      // Vault File Manager & Sandbox
      ipcMain.handle('vault:list', wrapIpcHandler((parentPath) => {
        return meshNetwork.listDirectory(parentPath || '', getMyUuid(), unlockedSet);
      }));

      ipcMain.handle('vault:search', wrapIpcHandler((query) => {
        const items = meshNetwork.searchVault(query || '', getMyUuid(), unlockedSet);
        return { ok: true, items };
      }));

      ipcMain.handle('vault:createFolder', wrapIpcHandler((parentPath, name) => {
        const node = meshNetwork.createFolder(parentPath || '', name, getMyUuid(), unlockedSet);
        return { ok: true, node: sanitizeNodeForPublic(node) };
      }));

      ipcMain.handle('vault:rename', wrapIpcHandler((relPath, newName) => {
        const node = meshNetwork.renameNode(relPath, newName, getMyUuid(), unlockedSet);
        return { ok: true, node: sanitizeNodeForPublic(node) };
      }));

      ipcMain.handle('vault:moveOrCopy', wrapIpcHandler((op, sourcePaths, targetParentPath, conflictStrategy) => {
        return meshNetwork.moveOrCopyNode(
          op,
          sourcePaths,
          targetParentPath || '',
          conflictStrategy || 'prompt',
          getMyUuid(),
          unlockedSet
        );
      }));

      ipcMain.handle('vault:deleteToTrash', wrapIpcHandler((relPath) => {
        const trashItem = meshNetwork.deleteToTrash(relPath, getMyUuid(), unlockedSet);
        return { ok: true, trashItem };
      }));

      ipcMain.handle('vault:deleteManyToTrash', wrapIpcHandler((relPaths) => {
        const list = Array.isArray(relPaths) ? relPaths : [];
        const actor = getMyUuid();
        const deleted = [];
        const errors = [];
        for (const rel of list) {
          try {
            const trashItem = meshNetwork.deleteToTrash(rel, actor, unlockedSet);
            deleted.push({ relPath: rel, trashItem });
          } catch (err) {
            if (err && (err.code === 'FILE_LOCKED_LIVE_EDIT' || err.code === 'LOCKED')) {
              return {
                ok: false,
                code: err.code,
                error: err.message,
                blockingAncestor: err.blockingAncestor || null,
                editors: err.editors,
                deleted
              };
            }
            errors.push({ relPath: rel, code: err?.code || 'ERROR', error: err?.message || 'Delete failed' });
          }
        }
        if (deleted.length === 0 && errors.length > 0) {
          return { ok: false, code: errors[0].code, error: errors[0].error, errors };
        }
        return { ok: true, deleted, errors };
      }));

      ipcMain.handle('vault:openFile', wrapIpcHandler((relPath, opts) => {
        return sandboxManager.openVaultFile(relPath, {
          ...(opts || {}),
          actorUuid: getMyUuid(),
          unlockedSet
        });
      }));

      ipcMain.handle('vault:closeSandboxSession', wrapIpcHandler((sessionId) => {
        return sandboxManager.closeSession(sessionId);
      }));

      ipcMain.handle('vault:getPreview', wrapIpcHandler((relPath) => {
        return sandboxManager.getFilePreviewData(relPath, getMyUuid(), unlockedSet);
      }));

      ipcMain.handle('vault:uploadFromDialog', wrapIpcHandler(async (targetParentPath) => {
        const res = await dialog.showOpenDialog(mainWindow, {
          properties: ['openFile', 'multiSelections']
        });
        if (res.canceled || !res.filePaths?.length) {
          return { ok: false, canceled: true };
        }
        const out = await sandboxManager.importOsPathsToVault(
          res.filePaths,
          targetParentPath || '',
          'prompt',
          getMyUuid(),
          unlockedSet
        );
        if (out.conflict) {
          return { ...out, osPaths: res.filePaths };
        }
        return out;
      }));

      ipcMain.handle('vault:uploadFolderFromDialog', wrapIpcHandler(async (targetParentPath) => {
        const res = await dialog.showOpenDialog(mainWindow, {
          properties: ['openDirectory', 'multiSelections']
        });
        if (res.canceled || !res.filePaths?.length) {
          return { ok: false, canceled: true };
        }
        const out = await sandboxManager.importOsPathsToVault(
          res.filePaths,
          targetParentPath || '',
          'prompt',
          getMyUuid(),
          unlockedSet
        );
        if (out.conflict) {
          return { ...out, osPaths: res.filePaths };
        }
        return out;
      }));

      ipcMain.handle('vault:uploadOsPaths', wrapIpcHandler((osPaths, targetParentPath, conflictStrategy) => {
        return sandboxManager.importOsPathsToVault(
          osPaths,
          targetParentPath || '',
          conflictStrategy || 'prompt',
          getMyUuid(),
          unlockedSet
        );
      }));

      ipcMain.handle('vault:saveCopyAs', wrapIpcHandler(async (relPath) => {
        const norm = normalizeRelPath(relPath);
        const actorUuid = getMyUuid();
        const acl = meshNetwork.computeEffectiveAcl(norm, actorUuid, unlockedSet);
        if (!acl.canRead) {
          return { ok: false, code: 'LOCKED', blockingAncestor: acl.blockingAncestor };
        }
        const res = await dialog.showSaveDialog(mainWindow, {
          defaultPath: path.basename(norm)
        });
        if (res.canceled || !res.filePath) {
          return { ok: false, canceled: true };
        }
        return sandboxManager.saveCopyToDisk(norm, res.filePath, actorUuid, unlockedSet);
      }));

      ipcMain.handle('vault:unlockFolder', wrapIpcHandler((relPath, password) => {
        return meshNetwork.verifyAndUnlockFolder(relPath, password, unlockedSet);
      }));

      ipcMain.handle('vault:updatePermissions', wrapIpcHandler((relPath, payload) => {
        const node = meshNetwork.updateFolderPermissions(relPath, payload || {}, getMyUuid());
        return { ok: true, node: sanitizeNodeForPublic(node) };
      }));

      ipcMain.handle('vault:getRecoveryInfo', wrapIpcHandler((relPath) => {
        const info = meshNetwork.getFolderRecoveryInfo(relPath);
        return { ok: true, ...info };
      }));

      ipcMain.handle('vault:recoverPassword', wrapIpcHandler((relPath, payload) => {
        return meshNetwork.recoverFolderPassword(relPath, payload || {});
      }));

      ipcMain.handle('vault:getProperties', wrapIpcHandler((relPath) => {
        const norm = normalizeRelPath(relPath);
        const actorUuid = getMyUuid();
        const acl = meshNetwork.computeEffectiveAcl(norm, actorUuid, unlockedSet);
        if (!acl.canRead) {
          return { ok: false, code: 'LOCKED', blockingAncestor: acl.blockingAncestor };
        }
        const node = db.getVaultNode(norm);
        if (!node) {
          return { ok: false, code: 'NOT_FOUND', error: 'Item not found' };
        }
        const identity = db.getIdentity();
        const owner = node.owner_uuid === identity?.uuid
          ? identity
          : db.getPeer(node.owner_uuid);
        const auditLogs = db.getAuditLogs({ targetPath: norm, limit: 50 });
        const dirStats = node.is_dir && typeof db.getVaultSubtreeStats === 'function'
          ? db.getVaultSubtreeStats(norm)
          : null;
        const pubNode = sanitizeNodeForPublic(node);
        if (dirStats) {
          pubNode.subtreeSize = dirStats.totalSize;
          pubNode.fileCount = dirStats.fileCount;
          pubNode.folderCount = dirStats.folderCount;
        }
        return {
          ok: true,
          node: pubNode,
          ownerName: owner?.display_name || node.owner_name || '',
          effectiveAcl: acl,
          auditLogs
        };
      }));

      // Trash
      ipcMain.handle('trash:list', wrapIpcHandler(() => {
        const items = meshNetwork.listTrash(getMyUuid(), unlockedSet);
        return { ok: true, items };
      }));

      ipcMain.handle('trash:restore', wrapIpcHandler((trashId) => {
        return meshNetwork.restoreFromTrash(trashId, getMyUuid());
      }));

      ipcMain.handle('trash:deleteForever', wrapIpcHandler((trashId) => {
        return meshNetwork.deleteTrashForever(trashId, getMyUuid());
      }));

      // Mobile Companion
      ipcMain.handle('mobile:getPairing', wrapIpcHandler(() => {
        return mobileServer.getPairingInfo();
      }));

      ipcMain.handle('mobile:rotateToken', wrapIpcHandler(() => {
        return mobileServer.rotateToken();
      }));

      ipcMain.handle('mobile:setAdapterPreferences', wrapIpcHandler(async (prefs) => {
        mobileServer.setAdapterPreferences(prefs || {});
        return await mobileServer.getPairingInfo();
      }));
    };

    const wireEngineEvents = () => {
      const chatConvEvents = [
        'chat:edit',
        'chat:delete',
        'chat:typing',
        'chat:receipt',
        'chat:reaction'
      ];

      for (const evt of chatConvEvents) {
        meshNetwork.on(evt, (payload) => {
          if (desktopAuthLoggedOut) return;
          const convId = payload?.conversation_id || payload?.conversationId;
          const actorUuid = getActiveActorUuid();
          if (!convId || !actorUuid || !db.isConversationMember(convId, actorUuid)) return;
          sendToRenderer(evt, payload);
        });
      }

      meshNetwork.on('conversations:changed', (payload) => {
        if (desktopAuthLoggedOut) return;
        const actorUuid = getActiveActorUuid();
        if (!actorUuid) return;
        if (payload?.conversationId && !db.isConversationMember(payload.conversationId, actorUuid)) {
          return;
        }
        sendToRenderer('conversations:changed', payload);
      });

      const forwardVaultEvents = [
        'vault:changed',
        'presence:changed',
        'trash:changed',
        'transfer:progress'
      ];

      for (const evt of forwardVaultEvents) {
        meshNetwork.on(evt, (payload) => sendToRenderer(evt, payload));
      }

      meshNetwork.on('chat:message', (msg) => {
        if (desktopAuthLoggedOut) return;
        const actorUuid = getActiveActorUuid();
        if (!msg?.conversation_id || !actorUuid || !db.isConversationMember(msg.conversation_id, actorUuid)) {
          return;
        }
        sendToRenderer('chat:message', msg);
        notifyIncomingMessage(msg);
      });

      meshNetwork.on('peers:changed', () => {
        if (!desktopAuthLoggedOut) {
          sendToRenderer('peers:changed', buildPeersForDesktopActor(getActiveActorUuid()));
        }
        updateTrayMenu();
      });

      meshNetwork.on('vault:remote-updated', (payload) => {
        if (payload?.relPath) {
          sandboxManager.onRemoteFileUpdated(payload.relPath, payload.editorName || 'Peer');
        }
        sendToRenderer('vault:remote-updated', payload);
      });

      meshNetwork.on('error', (err) => {
        console.error('[MeshNetwork error]', err?.message || err);
      });

      sandboxManager.on('vault:upload-progress', (payload) => {
        sendToRenderer('vault:upload-progress', payload);
      });

      sandboxManager.on('sandbox:conflict-saved', (payload) => {
        sendToRenderer('sandbox:conflict-saved', payload);
      });

      sandboxManager.on('sandbox:saved', (payload) => {
        sendToRenderer('sandbox:saved', payload);
      });

      sandboxManager.on('sandbox:sessions-changed', (sessions) => {
        sendToRenderer('sandbox:sessions-changed', sessions);
      });

      sandboxManager.on('sandbox:remote-updated', (payload) => {
        sendToRenderer('sandbox:remote-updated', payload);
        sendToRenderer('vault:remote-updated', payload);
      });
    };

    app.on('second-instance', () => {
      showAndFocusMainWindow();
    });

    app.whenReady().then(async () => {
      try {
        app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
      } catch (_) {
        // Non-fatal in dev or Linux environments
      }

      vaultPaths = resolveVaultPaths();
      ensureVaultPaths(vaultPaths);

      const dbPath = path.join(vaultPaths.metaDir, 'twinsync.db');
      const legacyDbPath = path.join(vaultPaths.metaDir, 'workmesh.db');
      if (!fs.existsSync(dbPath) && fs.existsSync(legacyDbPath)) {
        try {
          fs.copyFileSync(legacyDbPath, dbPath);
          if (fs.existsSync(legacyDbPath + '-wal')) fs.copyFileSync(legacyDbPath + '-wal', dbPath + '-wal');
          if (fs.existsSync(legacyDbPath + '-shm')) fs.copyFileSync(legacyDbPath + '-shm', dbPath + '-shm');
        } catch (_) {}
      }
      db = new TwinSyncDatabase(dbPath);
      const hostId = db.ensureIdentity();
      desktopAuthLoggedOut = Boolean(db.getSetting('desktop_logged_out', false));
      const savedActive = db.getSetting('desktop_active_account_uuid', null);
      if (savedActive && savedActive !== hostId.uuid && db.getPeer(savedActive)) {
        activeDesktopAccountUuid = savedActive;
      } else {
        activeDesktopAccountUuid = hostId.uuid;
      }

      meshNetwork = new MeshNetwork({ db, vaultPaths });
      sandboxManager = new SandboxManager({ db, meshNetwork, vaultPaths });
      mobileServer = new MobileServer({ db, meshNetwork, sandboxManager, vaultPaths, port: 41236 });

      registerIpcHandlers();
      wireEngineEvents();

      await meshNetwork.start();
      if (!desktopAuthLoggedOut && activeDesktopAccountUuid && activeDesktopAccountUuid !== hostId.uuid) {
        meshNetwork.registerHostedPeer(activeDesktopAccountUuid);
      }
      await mobileServer.start();

      createMainWindow();
      createTray();
    }).catch((err) => {
      console.error('TwinSync Pro startup error:', err);
      app.quit();
    });

    app.on('window-all-closed', () => {
      // Keep running in System Tray while Mesh + Mobile Companion stay active
    });

    app.on('before-quit', async () => {
      isQuitting = true;
      try {
        const hostUuid = db?.getIdentity()?.uuid;
        if (!desktopAuthLoggedOut && activeDesktopAccountUuid && activeDesktopAccountUuid !== hostUuid && meshNetwork) {
          meshNetwork.unregisterHostedPeer(activeDesktopAccountUuid);
        }
      } catch (_) {}
      try { if (sandboxManager) await sandboxManager.cleanupAll(); } catch (_) {}
      try { if (mobileServer) await mobileServer.stop(); } catch (_) {}
      try { if (meshNetwork) await meshNetwork.stop(); } catch (_) {}
      try { if (db) db.close(); } catch (_) {}
    });
  }
}

module.exports = {
  resolveVaultPaths,
  ensureVaultPaths,
  sanitizeIdentityForDesktop,
  sanitizePeersForDesktop
};
