'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const dgram = require('dgram');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const WebSocket = require('ws');
const AdmZip = require('adm-zip');

const { TwinSyncDatabase } = require('../database');
const { MeshNetwork, parseManualPeerEntry } = require('../meshNetwork');
const {
  SandboxManager,
  zipDirectoryFast,
  extractZipSafe,
  decodeZipEntryName,
  normalizeLegacyZipUtf8IfNeeded,
} = require('../sandboxManager');
const { MobileServer, classifyAdapter } = require('../mobileServer');
const { sanitizeIdentityForDesktop } = require('../main');
const {
  checkWindowsNetworkHealth,
  findCachedInstaller,
  importInstallerFile,
  formatRuleList,
  isVirtualAdapterName,
  parseRegistryFirewallRules,
} = require('../networkHealth');

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECOVERY_KEY_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;
const RECOVERY_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getFreeUdpPort() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', reject);
    sock.bind(0, () => {
      const port = sock.address().port;
      sock.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, { timeoutMs = 10000, intervalMs = 50, desc = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for: ${desc}${lastErr ? ` (last error: ${lastErr.message})` : ''}`);
}

function createTempVault(tag) {
  const vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), `wm_int_${tag}_`));
  const vaultPaths = {
    vaultRoot,
    filesDir: path.join(vaultRoot, 'files'),
    trashDir: path.join(vaultRoot, '.trash'),
    chatBlobsDir: path.join(vaultRoot, '.chat_blobs'),
    metaDir: path.join(vaultRoot, '.meta'),
    stagingDir: path.join(vaultRoot, '.meta', 'staging'),
    installersDir: path.join(vaultRoot, '.installers'),
  };
  for (const dir of Object.values(vaultPaths)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return vaultPaths;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function httpRequest(port, method, urlPath, { token = null, body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (token) {
      reqHeaders.Authorization = `Bearer ${token}`;
    }
    let payloadStr = null;
    if (body !== null && body !== undefined) {
      payloadStr = typeof body === 'string' ? body : JSON.stringify(body);
      if (!reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      reqHeaders['Content-Length'] = Buffer.byteLength(payloadStr);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const rawBuf = Buffer.concat(chunks);
          const raw = rawBuf.toString('utf8');
          let data = raw;
          try {
            data = JSON.parse(raw);
          } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, data, raw, rawBuf });
        });
      }
    );
    req.on('error', reject);
    if (payloadStr !== null) {
      req.write(payloadStr);
    }
    req.end();
  });
}

async function runTests() {
  const tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wm_int_fixtures_'));
  const vaultA = createTempVault('peerA');
  const vaultB = createTempVault('peerB');

  const openedPathsA = [];
  const openedPathsB = [];

  const dbA = new TwinSyncDatabase(path.join(vaultA.metaDir, 'twinsync.db'));
  const dbB = new TwinSyncDatabase(path.join(vaultB.metaDir, 'twinsync.db'));

  let meshA = null;
  let meshB = null;
  let sandboxA = null;
  let sandboxB = null;
  let mobileA = null;
  let mobileB = null;
  let mobilePortA = 0;
  let mobilePortB = 0;

  const unlockedA = new Set();
  const unlockedB = new Set();

  let passed = 0;
  const runStep = async (name, fn) => {
    process.stdout.write(`  [TEST] ${name} ... `);
    await fn();
    passed += 1;
    process.stdout.write('PASS\n');
  };

  try {
    let idA;
    let idB;
    let sharedUdpPort;

    // -------------------------------------------------------------------------
    // 1. Onboarding & Profile Broadcast
    // -------------------------------------------------------------------------
    await runStep('1. Onboarding (UUID v4, 12-char Master Key, Security Q&A) & Profile Broadcast', async () => {
      const initA = dbA.ensureIdentity();
      const initB = dbB.ensureIdentity();

      assert(UUID_V4_RE.test(initA.uuid), 'Peer A UUID must be valid v4');
      assert(UUID_V4_RE.test(initB.uuid), 'Peer B UUID must be valid v4');
      assert.notStrictEqual(initA.uuid, initB.uuid, 'Peer UUIDs must be unique');
      assert(RECOVERY_KEY_RE.test(initA.master_recovery_key), 'Peer A Master Recovery Key must match XXXX-XXXX-XXXX');
      assert(RECOVERY_KEY_RE.test(initB.master_recovery_key), 'Peer B Master Recovery Key must match XXXX-XXXX-XXXX');

      idA = dbA.completeOnboarding({
        displayName: 'Alice',
        avatarData: 'data:image/png;base64,QUFB',
        securityQuestion: 'First pet?',
        securityAnswer: 'Fluffy',
      });
      idB = dbB.completeOnboarding({
        displayName: 'Bob',
        avatarData: 'data:image/png;base64,QkJC',
        securityQuestion: 'Birth city?',
        securityAnswer: 'Cairo',
      });

      assert.strictEqual(idA.onboarded, true);
      assert.strictEqual(idB.onboarded, true);
      assert.strictEqual(idA.display_name, 'Alice');
      assert.strictEqual(idB.display_name, 'Bob');

      sharedUdpPort = await getFreeUdpPort();

      meshA = new MeshNetwork({
        db: dbA,
        vaultPaths: vaultA,
        udpPort: sharedUdpPort,
        wsPort: 0,
        broadcastAddresses: ['127.0.0.1'],
        discoveryIntervalMs: 250,
      });
      await meshA.start();

      meshB = new MeshNetwork({
        db: dbB,
        vaultPaths: vaultB,
        udpPort: sharedUdpPort,
        wsPort: 0,
        broadcastAddresses: ['127.0.0.1'],
        discoveryIntervalMs: 250,
      });
      await meshB.start();

      sandboxA = new SandboxManager({
        db: dbA,
        meshNetwork: meshA,
        vaultPaths: vaultA,
        openPathFn: async (p) => {
          openedPathsA.push(p);
          return '';
        },
      });
      sandboxB = new SandboxManager({
        db: dbB,
        meshNetwork: meshB,
        vaultPaths: vaultB,
        openPathFn: async (p) => {
          openedPathsB.push(p);
          return '';
        },
      });

      meshA.on('vault:remote-updated', (payload) => {
        if (payload?.relPath) sandboxA.onRemoteFileUpdated(payload.relPath, payload.editorName || 'Peer');
      });
      meshB.on('vault:remote-updated', (payload) => {
        if (payload?.relPath) sandboxB.onRemoteFileUpdated(payload.relPath, payload.editorName || 'Peer');
      });

      await waitFor(
        () => meshA.getStatus().onlineCount >= 1 && meshB.getStatus().onlineCount >= 1,
        { desc: 'initial UDP discovery & WS mesh connection' }
      );

      const peerAOnB = await waitFor(() => {
        const p = dbB.getPeer(idA.uuid);
        return p && p.security_question === 'First pet?' && p.recovery_key_hash ? p : null;
      }, { desc: 'Peer A identity & recovery hashes synced to Peer B' });

      assert.strictEqual(peerAOnB.display_name, 'Alice');
      assert.strictEqual(peerAOnB.avatar_data, 'data:image/png;base64,QUFB');
      assert.strictEqual(peerAOnB.master_recovery_key, undefined, 'Raw Master Recovery Key must never be broadcast');

      // Profile update live broadcast
      dbA.updateProfile({ displayName: 'Alice Prime', avatarData: 'data:image/png;base64,Q0ND' });
      meshA.broadcastProfileUpdate();

      await waitFor(() => {
        const p = dbB.getPeer(idA.uuid);
        return p && p.display_name === 'Alice Prime' && p.avatar_data === 'data:image/png;base64,Q0ND';
      }, { desc: 'profile update propagated to Peer B' });

      // Restore friendly name for subsequent readable tests
      dbA.updateProfile({ displayName: 'Alice' });
      meshA.broadcastProfileUpdate();
      await waitFor(() => dbB.getPeer(idA.uuid)?.display_name === 'Alice', { desc: 'Alice name restored' });
    });

    // -------------------------------------------------------------------------
    // 2. UDP Discovery + WS Mesh + UUID Persistence Across IP/Port Change
    // -------------------------------------------------------------------------
    let dmConv;
    await runStep('2. UDP Discovery + WS Mesh + UUID identity persistence across IP/port change', async () => {
      dmConv = dbA.ensureDmConversation(idA.uuid, idB.uuid);
      const oldWsPortB = meshB.wsPort;

      await meshB.stop();
      await waitFor(
        () => meshA.getStatus().onlineCount === 0 && dbA.getPeer(idB.uuid)?.status === 'offline',
        { desc: 'Peer A detects Peer B offline' }
      );

      // Simulate stale IP/port stored on Peer A before Peer B returns from a new endpoint
      dbA.upsertPeer({ uuid: idB.uuid, ip: '10.99.99.99', ws_port: 59999, status: 'offline' });

      await meshB.start();
      const newWsPortB = meshB.wsPort;
      assert(newWsPortB > 0, 'New ephemeral WS port should be assigned');

      await waitFor(
        () => meshA.getStatus().onlineCount >= 1 && meshB.getStatus().onlineCount >= 1,
        { desc: 're-discovery and WS reconnect after endpoint change' }
      );

      const peerBOnA = await waitFor(() => {
        const p = dbA.getPeer(idB.uuid);
        return p && p.ws_port === newWsPortB && p.status === 'online' ? p : null;
      }, { desc: 'Peer A updated Peer B IP/port while preserving UUID' });

      assert.strictEqual(peerBOnA.ip, '127.0.0.1');
      assert.strictEqual(dbA.getPeers().length, 1, 'No duplicate peer row should be created');
      assert(dbA.getConversation(dmConv.id), 'Existing DM conversation preserved across IP/port change');
      assert(oldWsPortB !== newWsPortB || peerBOnA.ip === '127.0.0.1');
    });

    // -------------------------------------------------------------------------
    // 3. DM & Group, Universal Reply (attachment + deep-link), Edit, Delete, Reactions, Read Receipts
    // -------------------------------------------------------------------------
    await runStep('3. DM & Group, Universal Reply, Edit, Delete, Reactions, Read Receipts', async () => {
      // Text DM
      const msg1 = meshA.sendChatMessage({
        conversationId: dmConv.id,
        type: 'text',
        body: 'Hello Bob!',
      });

      await waitFor(() => dbB.getMessageById(msg1.id), { desc: 'Peer B receives text message' });
      await waitFor(
        () => dbA.getMessageById(msg1.id)?.receiptStatus === 'delivered',
        { desc: 'Peer A receives delivered receipt' }
      );

      // Attachment message + Deep-link message for Universal Reply
      const sampleAttachPath = path.join(tempWorkDir, 'brief.txt');
      fs.writeFileSync(sampleAttachPath, 'Project brief details');
      const attMeta = await sandboxA.prepareDirectChatAttachment(sampleAttachPath);
      const msgFile = meshA.sendChatMessage({
        conversationId: dmConv.id,
        type: 'file',
        body: 'See brief',
        attachment: attMeta,
      });
      const msgLink = meshA.sendChatMessage({
        conversationId: dmConv.id,
        type: 'vault_link',
        body: 'Vault deep link',
        vault_link_path: 'Shared/Guide.txt',
        vault_link_is_dir: false,
      });
      const msgToDelete = meshA.sendChatMessage({
        conversationId: dmConv.id,
        type: 'text',
        body: 'Temporary message to delete',
      });

      await waitFor(
        () => dbB.getMessageById(msgFile.id) && dbB.getMessageById(msgLink.id) && dbB.getMessageById(msgToDelete.id),
        { desc: 'Peer B receives attachment, vault link, and deletable message' }
      );

      // Universal Reply to attachment AND to vault deep link
      const replyToFile = meshB.sendChatMessage({
        conversationId: dmConv.id,
        type: 'text',
        body: 'Received brief!',
        replyToId: msgFile.id,
      });
      const replyToLink = meshB.sendChatMessage({
        conversationId: dmConv.id,
        type: 'text',
        body: 'Opening vault link!',
        replyToId: msgLink.id,
      });

      const hydratedFileReplyA = await waitFor(() => dbA.getMessageById(replyToFile.id), { desc: 'reply to file synced to A' });
      const hydratedLinkReplyA = await waitFor(() => dbA.getMessageById(replyToLink.id), { desc: 'reply to deep-link synced to A' });
      assert.strictEqual(hydratedFileReplyA.replyTo.id, msgFile.id);
      assert.strictEqual(hydratedFileReplyA.replyTo.attachment.originalName, 'brief.txt');
      assert.strictEqual(hydratedLinkReplyA.replyTo.id, msgLink.id);
      assert.strictEqual(hydratedLinkReplyA.replyTo.vault_link_path, 'Shared/Guide.txt');

      // Edit & Soft Delete
      meshA.editChatMessage(msg1.id, 'Hello Bob (edited)');
      await waitFor(
        () => dbB.getMessageById(msg1.id)?.body === 'Hello Bob (edited)' && Boolean(dbB.getMessageById(msg1.id)?.edited_at),
        { desc: 'edited message synced to B' }
      );

      meshA.deleteChatMessage(msgToDelete.id);
      await waitFor(
        () => Boolean(dbB.getMessageById(msgToDelete.id)?.deleted_at) && dbB.getMessageById(msgToDelete.id)?.body === '',
        { desc: 'soft delete synced to B' }
      );

      // Reactions
      meshB.toggleReaction(msg1.id, '👍');
      await waitFor(
        () => dbA.getMessageById(msg1.id)?.reactions?.some((r) => r.peer_uuid === idB.uuid && r.emoji === '👍'),
        { desc: 'reaction added synced to A' }
      );
      meshB.toggleReaction(msg1.id, '👍');
      await waitFor(
        () => dbA.getMessageById(msg1.id)?.reactions?.length === 0,
        { desc: 'reaction toggled off synced to A' }
      );

      // Read Receipts
      meshB.markConversationRead(dmConv.id);
      await waitFor(
        () => dbA.getMessageById(msg1.id)?.receiptStatus === 'read',
        { desc: 'read receipt upgraded on A' }
      );

      // Group Creation
      const groupConv = meshA.createGroup({
        name: 'Engineering Core',
        memberUuids: [idB.uuid],
      });
      await waitFor(
        () => dbB.getConversation(groupConv.id),
        { desc: 'Group synced to Peer B' }
      );
      const groupMsg = meshB.sendChatMessage({
        conversationId: groupConv.id,
        type: 'text',
        body: 'Welcome to Engineering Core!',
      });
      await waitFor(() => dbA.getMessageById(groupMsg.id), { desc: 'Group message delivered to A' });
    });

    // -------------------------------------------------------------------------
    // 4. Offline-First & Delta Sync + 64KB Chunked Transfer
    // -------------------------------------------------------------------------
    await runStep('4. Offline-First & Delta Sync (missed messages + >64KB file via Chunked Transfer)', async () => {
      await meshB.stop();
      await waitFor(() => meshA.getStatus().onlineCount === 0, { desc: 'Peer B offline' });

      const offlineMsg = meshA.sendChatMessage({
        conversationId: dmConv.id,
        type: 'text',
        body: 'Missed message while offline',
      });

      meshA.createFolder('', 'Shared', idA.uuid, unlockedA);
      const bigPayload = Buffer.from('WORKMESH_CHUNK_TEST_'.repeat(5000), 'utf8'); // ~100KB (>64KB)
      const bigSrcPath = path.join(tempWorkDir, 'OfflineBigReport.txt');
      fs.writeFileSync(bigSrcPath, bigPayload);
      const importRes = await sandboxA.importOsPathsToVault([bigSrcPath], 'Shared', 'overwrite', idA.uuid, unlockedA);
      assert.strictEqual(importRes.ok, true);

      let progressSeen = false;
      const onProgress = (ev) => {
        if (ev && ev.relPath === 'Shared/OfflineBigReport.txt') progressSeen = true;
      };
      meshB.on('transfer:progress', onProgress);

      await meshB.start();
      await waitFor(() => meshA.getStatus().onlineCount >= 1 && meshB.getStatus().onlineCount >= 1, {
        desc: 'Peer B reconnected',
      });

      const pulledMsg = await waitFor(() => dbB.getMessageById(offlineMsg.id), {
        desc: 'missed offline message pulled via Delta Sync',
      });
      assert.strictEqual(pulledMsg.body, 'Missed message while offline');

      const destBigOnB = path.join(vaultB.filesDir, 'Shared', 'OfflineBigReport.txt');
      await waitFor(
        () => fs.existsSync(destBigOnB) && sha256File(destBigOnB) === sha256Buffer(bigPayload),
        { desc: 'offline Vault file pulled via Chunked Transfer with exact SHA-256' }
      );
      assert.strictEqual(progressSeen, true, 'transfer:progress event emitted during chunked transfer');
      meshB.removeListener('transfer:progress', onProgress);
    });

    // -------------------------------------------------------------------------
    // 5. Direct Folder Attachment -> Chunked Transfer -> Quick Preview + Save to PC + Save to Vault
    // -------------------------------------------------------------------------
    let folderAttForMobileTest;
    await runStep('5. Direct Folder Attachment (auto-zip, chunk transfer, Quick Preview, Save to PC & Vault)', async () => {
      const srcPackDir = path.join(tempWorkDir, 'DesignAssets');
      fs.mkdirSync(path.join(srcPackDir, 'icons'), { recursive: true });
      fs.writeFileSync(path.join(srcPackDir, 'notes.txt'), 'Pack readme v1');
      fs.writeFileSync(path.join(srcPackDir, 'icons', 'logo.svg'), '<svg></svg>');

      const folderAtt = await sandboxA.prepareDirectChatAttachment(srcPackDir);
      folderAttForMobileTest = folderAtt;
      assert.strictEqual(folderAtt.isFolder, true);
      assert.strictEqual(folderAtt.entryCount, 2);
      assert(folderAtt.fileName.endsWith('.zip'));

      const folderMsg = meshA.sendChatMessage({
        conversationId: dmConv.id,
        type: 'folder',
        body: 'Print these 5 copies',
        attachment: folderAtt,
      });

      await waitFor(() => dbB.getMessageById(folderMsg.id), { desc: 'Peer B receives folder chat message' });
      const localBlobPath = await meshB.ensureChatBlobAvailable(folderAtt.blobId, folderAtt.fileName, idA.uuid);
      assert(fs.existsSync(localBlobPath), 'Zipped folder blob transferred to Peer B');

      // Quick Folder Preview
      const preview = await sandboxB.openChatAttachment(folderAtt);
      assert.strictEqual(preview.ok, true);
      assert.strictEqual(preview.isFolder, true);
      assert(preview.entries.some((e) => e.relPath === 'notes.txt' && !e.isDir));
      assert(preview.entries.some((e) => e.relPath === 'icons/logo.svg' && !e.isDir));

      const beforeOpenCount = openedPathsB.length;
      const entryRes = await sandboxB.openExtractedFolderEntry(preview.sessionId, 'icons/logo.svg');
      assert.strictEqual(entryRes.ok, true);
      assert.strictEqual(openedPathsB.length, beforeOpenCount + 1);
      assert.strictEqual(path.basename(openedPathsB[openedPathsB.length - 1]), 'logo.svg');
      await sandboxB.closeSession(preview.sessionId);

      // Save to PC
      const pcSaveDir = path.join(tempWorkDir, 'SavedToPcFolder');
      const savePcRes = await sandboxB.saveChatAttachmentToDisk(folderAtt, pcSaveDir);
      assert.strictEqual(savePcRes.ok, true);
      assert.strictEqual(fs.readFileSync(path.join(pcSaveDir, 'notes.txt'), 'utf8'), 'Pack readme v1');
      assert.strictEqual(fs.readFileSync(path.join(pcSaveDir, 'icons', 'logo.svg'), 'utf8'), '<svg></svg>');

      // Save to Vault
      meshB.createFolder('', 'ReceivedPacks', idB.uuid, unlockedB);
      const saveVaultRes = await sandboxB.saveChatAttachmentToVault(
        folderAtt,
        'ReceivedPacks',
        'keep_both',
        idB.uuid,
        unlockedB
      );
      assert.strictEqual(saveVaultRes.ok, true);
      assert(
        fs.existsSync(path.join(vaultB.filesDir, 'ReceivedPacks', 'DesignAssets', 'notes.txt')),
        'Folder extracted cleanly into Peer B Vault'
      );
      await waitFor(
        () => dbA.getVaultNode('ReceivedPacks/DesignAssets/icons/logo.svg'),
        { desc: 'Saved folder in Vault synced to Peer A' }
      );
    });

    // -------------------------------------------------------------------------
    // 6. Smart Vault-to-Chat Sharing of Protected File (Deep-Link vs Independent Copy)
    // -------------------------------------------------------------------------
    await runStep('6. Smart Vault-to-Chat Sharing (Deep-Link enforces ACL vs Independent Chat Copy)', async () => {
      meshA.createFolder('', 'Finance', idA.uuid, unlockedA);
      meshA.updateFolderPermissions(
        'Finance',
        { permMode: 'private', password: 'fin-password-99' },
        idA.uuid
      );
      meshA.createFolder('Finance', 'Q4', idA.uuid, unlockedA);

      const salariesSrc = path.join(tempWorkDir, 'Salaries.xlsx');
      fs.writeFileSync(salariesSrc, 'CONFIDENTIAL_Q4_SALARIES_DATA');
      const imp = await sandboxA.importOsPathsToVault([salariesSrc], 'Finance/Q4', 'overwrite', idA.uuid, unlockedA);
      assert.strictEqual(imp.ok, true);

      await waitFor(
        () =>
          dbB.getVaultNode('Finance/Q4/Salaries.xlsx') &&
          fs.existsSync(path.join(vaultB.filesDir, 'Finance', 'Q4', 'Salaries.xlsx')),
        { desc: 'Protected /Finance/Q4/Salaries.xlsx synced to Peer B storage' }
      );

      // Deep-link share -> Peer B without unlocking /Finance is blocked
      const linkMsg = meshA.sendChatMessage({
        conversationId: dmConv.id,
        type: 'vault_link',
        body: 'Protected link',
        vault_link_path: 'Finance/Q4/Salaries.xlsx',
        vault_link_is_dir: false,
      });
      await waitFor(() => dbB.getMessageById(linkMsg.id), { desc: 'Peer B receives vault deep-link' });

      const lockedOpen = await sandboxB.openVaultFile('Finance/Q4/Salaries.xlsx', {
        actorUuid: idB.uuid,
        unlockedSet: new Set(),
      });
      assert.strictEqual(lockedOpen.ok, false);
      assert.strictEqual(lockedOpen.code, 'LOCKED');
      assert.strictEqual(lockedOpen.blockingAncestor.relPath, 'Finance');

      // Independent Chat Copy -> Peer B opens without unlocking /Finance!
      const copyAtt = await sandboxA.prepareIndependentVaultCopyForChat(
        'Finance/Q4/Salaries.xlsx',
        idA.uuid,
        unlockedA
      );
      assert.strictEqual(copyAtt.ok, true);

      const copyMsg = meshA.sendChatMessage({
        conversationId: dmConv.id,
        type: 'file',
        body: 'Independent copy for everyone',
        attachment: copyAtt,
      });
      await waitFor(() => dbB.getMessageById(copyMsg.id), { desc: 'Peer B receives independent chat copy' });
      await meshB.ensureChatBlobAvailable(copyAtt.blobId, copyAtt.fileName, idA.uuid);

      const openCopyRes = await sandboxB.openChatAttachment(copyAtt);
      assert.strictEqual(openCopyRes.ok, true);
      assert.strictEqual(openCopyRes.fileName, 'Salaries.xlsx');
      const copiedDiskPath = path.join(openCopyRes.tempDir, openCopyRes.fileName);
      assert.strictEqual(fs.readFileSync(copiedDiskPath, 'utf8'), 'CONFIDENTIAL_Q4_SALARIES_DATA');
      fs.rmSync(openCopyRes.tempDir, { recursive: true, force: true });
    });

    // -------------------------------------------------------------------------
    // 7. Temp Shadow Sandbox (wm_XXXX, Read-Only, Ctrl+S Atomic Safe Replace)
    // -------------------------------------------------------------------------
    await runStep('7. Temp Shadow Sandbox (wm_XXXX filename preservation, Read-Only, Ctrl+S Atomic Safe Replace)', async () => {
      const contractSrc = path.join(tempWorkDir, 'Contract.txt');
      fs.writeFileSync(contractSrc, 'Contract v1');
      await sandboxA.importOsPathsToVault([contractSrc], 'Shared', 'overwrite', idA.uuid, unlockedA);

      await waitFor(
        () => fs.existsSync(path.join(vaultB.filesDir, 'Shared', 'Contract.txt')),
        { desc: 'Shared/Contract.txt synced to Peer B' }
      );

      // View mode (OS Read-Only)
      const viewSess = await sandboxB.openVaultFile('Shared/Contract.txt', {
        actorUuid: idB.uuid,
        forceReadOnly: true,
      });
      assert.strictEqual(viewSess.ok, true);
      assert.strictEqual(viewSess.mode, 'view');
      assert.strictEqual(viewSess.fileName, 'Contract.txt');
      assert(/^wm_[0-9a-f]{6}$/.test(path.basename(viewSess.tempDir)), 'Temp dir must match wm_XXXX');
      const viewTempFile = path.join(viewSess.tempDir, 'Contract.txt');
      assert.strictEqual(openedPathsB[openedPathsB.length - 1], viewTempFile);
      assert.strictEqual(fs.statSync(viewTempFile).mode & 0o222, 0, 'View sandbox file must be OS Read-Only');
      await sandboxB.closeSession(viewSess.sessionId);
      assert(!fs.existsSync(viewSess.tempDir), 'Temp sandbox dir cleaned up after close');

      // Edit mode + Ctrl+S Atomic Safe Replace
      const editSess = await sandboxA.openVaultFile('Shared/Contract.txt', { actorUuid: idA.uuid });
      assert.strictEqual(editSess.ok, true);
      assert.strictEqual(editSess.mode, 'edit');
      const editTempFile = path.join(editSess.tempDir, 'Contract.txt');

      let savedEventFired = false;
      sandboxA.once('sandbox:saved', (ev) => {
        if (ev.relPath === 'Shared/Contract.txt') savedEventFired = true;
      });

      fs.writeFileSync(editTempFile, 'Contract v2 from Ctrl+S');
      await waitFor(() => savedEventFired, { desc: 'Ctrl+S triggers sandbox:saved atomic replace' });

      assert.strictEqual(
        fs.readFileSync(path.join(vaultA.filesDir, 'Shared', 'Contract.txt'), 'utf8'),
        'Contract v2 from Ctrl+S'
      );

      await waitFor(
        () => fs.readFileSync(path.join(vaultB.filesDir, 'Shared', 'Contract.txt'), 'utf8') === 'Contract v2 from Ctrl+S',
        { desc: 'Updated Contract synced to Peer B' }
      );

      // Office-style atomic temp-rename save inside shadow sandbox
      let atomicSavedEvent = false;
      sandboxA.once('sandbox:saved', (ev) => {
        if (ev.relPath === 'Shared/Contract.txt') atomicSavedEvent = true;
      });
      const officeTmp = path.join(editSess.tempDir, 'Contract.tmp');
      fs.writeFileSync(officeTmp, 'Contract v3 from Office Rename');
      fs.renameSync(officeTmp, editTempFile);
      await waitFor(() => atomicSavedEvent, { desc: 'Atomic temp-rename triggers sandbox:saved' });
      await waitFor(
        () => fs.readFileSync(path.join(vaultB.filesDir, 'Shared', 'Contract.txt'), 'utf8') === 'Contract v3 from Office Rename',
        { desc: 'Office-renamed Contract synced to Peer B' }
      );

      await sandboxA.closeSession(editSess.sessionId);
    });

    // -------------------------------------------------------------------------
    // 8. Co-Editing Warning + Conflict Branching
    // -------------------------------------------------------------------------
    await runStep('8. Co-Editing Warning + Conflict Branching (نسخة متعارضة)', async () => {
      const coSrc = path.join(tempWorkDir, 'CoDoc.txt');
      fs.writeFileSync(coSrc, 'CoDoc Base v1');
      await sandboxA.importOsPathsToVault([coSrc], 'Shared', 'overwrite', idA.uuid, unlockedA);
      await waitFor(
        () =>
          dbB.getVaultNode('Shared/CoDoc.txt') &&
          fs.existsSync(path.join(vaultB.filesDir, 'Shared', 'CoDoc.txt')),
        { desc: 'Shared/CoDoc.txt synced to Peer B' }
      );

      const sessA = await sandboxA.openVaultFile('Shared/CoDoc.txt', { actorUuid: idA.uuid });
      assert.strictEqual(sessA.ok, true);

      await waitFor(
        () => meshB.getActiveEditors('Shared/CoDoc.txt', idB.uuid).length === 1,
        { desc: 'Peer B sees Peer A edit lock' }
      );

      // Peer B receives COEDIT_WARNING
      const warnRes = await sandboxB.openVaultFile('Shared/CoDoc.txt', { actorUuid: idB.uuid });
      assert.strictEqual(warnRes.ok, false);
      assert.strictEqual(warnRes.code, 'COEDIT_WARNING');
      assert.strictEqual(warnRes.editors.length, 1);

      // Peer B acknowledges co-edit warning
      const sessB = await sandboxB.openVaultFile('Shared/CoDoc.txt', {
        actorUuid: idB.uuid,
        acknowledgeCoEdit: true,
      });
      assert.strictEqual(sessB.ok, true);

      // Peer A saves first -> syncs to Peer B
      let remoteUpdatedOnB = false;
      sandboxB.once('sandbox:remote-updated', (ev) => {
        if (ev.relPath === 'Shared/CoDoc.txt') remoteUpdatedOnB = true;
      });
      fs.writeFileSync(path.join(sessA.tempDir, 'CoDoc.txt'), 'Alice edit v2');

      await waitFor(
        () =>
          remoteUpdatedOnB &&
          fs.readFileSync(path.join(vaultB.filesDir, 'Shared', 'CoDoc.txt'), 'utf8') === 'Alice edit v2',
        { desc: 'Alice edit synced to Peer B while Bob has file open' }
      );

      // Peer B saves against stale baseSha256 -> conflict branch created!
      let conflictEvent = null;
      sandboxB.once('sandbox:conflict-saved', (ev) => {
        conflictEvent = ev;
      });
      fs.writeFileSync(path.join(sessB.tempDir, 'CoDoc.txt'), 'Bob edit v2');

      await waitFor(() => conflictEvent, { desc: 'Conflict Branch created on Peer B' });
      assert(conflictEvent.fileName.includes('نسخة متعارضة'), 'Conflict file name must include نسخة متعارضة');

      const conflictDiskB = path.join(vaultB.filesDir, conflictEvent.conflictRelPath);
      const conflictDiskA = path.join(vaultA.filesDir, conflictEvent.conflictRelPath);
      assert.strictEqual(fs.readFileSync(conflictDiskB, 'utf8'), 'Bob edit v2');

      await waitFor(
        () => fs.existsSync(conflictDiskA) && fs.readFileSync(conflictDiskA, 'utf8') === 'Bob edit v2',
        { desc: 'Conflict branch synced to Peer A' }
      );
      assert.strictEqual(
        fs.readFileSync(path.join(vaultA.filesDir, 'Shared', 'CoDoc.txt'), 'utf8'),
        'Alice edit v2',
        'Original file preserves Alice edit'
      );

      await sandboxA.closeSession(sessA.sessionId);
      await sandboxB.closeSession(sessB.sessionId);
    });

    // -------------------------------------------------------------------------
    // 9. Live-Edit Guard (blocked under edit lock, allowed under view lock)
    // -------------------------------------------------------------------------
    await runStep('9. Live-Edit Guard (rename/move/delete blocked under edit lock, allowed under view lock)', async () => {
      const guardSrc = path.join(tempWorkDir, 'GuardFile.txt');
      fs.writeFileSync(guardSrc, 'Guard me');
      await sandboxA.importOsPathsToVault([guardSrc], 'Shared', 'overwrite', idA.uuid, unlockedA);
      await waitFor(() => dbB.getVaultNode('Shared/GuardFile.txt'), { desc: 'GuardFile synced to B' });

      const editSess = await sandboxA.openVaultFile('Shared/GuardFile.txt', { actorUuid: idA.uuid });
      await waitFor(() => meshB.getActiveEditors('Shared/GuardFile.txt', idB.uuid).length === 1, {
        desc: 'edit lock visible on Peer B',
      });

      assert.throws(
        () => meshB.renameNode('Shared/GuardFile.txt', 'GuardRenamed.txt', idB.uuid, unlockedB),
        (err) => err.code === 'FILE_LOCKED_LIVE_EDIT'
      );
      assert.throws(
        () => meshB.moveOrCopyNode('move', ['Shared/GuardFile.txt'], '', 'overwrite', idB.uuid, unlockedB),
        (err) => err.code === 'FILE_LOCKED_LIVE_EDIT'
      );
      assert.throws(
        () => meshB.deleteToTrash('Shared/GuardFile.txt', idB.uuid, unlockedB),
        (err) => err.code === 'FILE_LOCKED_LIVE_EDIT'
      );

      await sandboxA.closeSession(editSess.sessionId);
      await waitFor(() => meshB.getActiveEditors('Shared/GuardFile.txt', idB.uuid).length === 0, {
        desc: 'edit lock released on Peer B',
      });

      // Open in view-only lock -> rename/move/delete MUST be allowed!
      const viewSess = await sandboxA.openVaultFile('Shared/GuardFile.txt', {
        actorUuid: idA.uuid,
        forceReadOnly: true,
      });
      await waitFor(() => meshB.getFilePresence('Shared/GuardFile.txt').length === 1, {
        desc: 'view lock visible on Peer B',
      });

      const renamed = meshB.renameNode('Shared/GuardFile.txt', 'GuardRenamed.txt', idB.uuid, unlockedB);
      assert.strictEqual(renamed.rel_path, 'Shared/GuardRenamed.txt');

      const moved = meshB.moveOrCopyNode('move', ['Shared/GuardRenamed.txt'], '', 'overwrite', idB.uuid, unlockedB);
      assert.strictEqual(moved.ok, true);

      const trashed = meshB.deleteToTrash('GuardRenamed.txt', idB.uuid, unlockedB);
      assert.strictEqual(trashed.original_rel_path, 'GuardRenamed.txt');

      await sandboxA.closeSession(viewSess.sessionId);
    });

    // -------------------------------------------------------------------------
    // 10. Strict Ancestor ACL Inheritance & Tampered Remote Update Rejection
    // -------------------------------------------------------------------------
    await runStep('10. Strict Ancestor ACL Inheritance + Tampered Remote Write Rejection + Password Unlock', async () => {
      // Unauthorized Peer B (empty unlockedB)
      const listBlocked = meshB.listDirectory('Finance/Q4', idB.uuid, unlockedB);
      assert.strictEqual(listBlocked.ok, false);
      assert.strictEqual(listBlocked.locked, true);
      assert.strictEqual(listBlocked.blockingAncestor.relPath, 'Finance');

      const searchBlocked = meshB.searchVault('Salaries', idB.uuid, unlockedB);
      assert.strictEqual(
        searchBlocked.some((n) => n.rel_path.includes('Salaries')),
        false,
        'Search must hide protected descendants'
      );

      const openBlocked = await sandboxB.openVaultFile('Finance/Q4/Salaries.xlsx', {
        actorUuid: idB.uuid,
        unlockedSet: unlockedB,
      });
      assert.strictEqual(openBlocked.ok, false);
      assert.strictEqual(openBlocked.code, 'LOCKED');

      // Tampered remote VAULT_FILE_UPDATE sent directly from Peer B to Peer A must be REJECTED
      const beforeNodeA = dbA.getVaultNode('Finance/Q4/Salaries.xlsx');
      meshB.sendToPeer(idA.uuid, {
        type: 'VAULT_FILE_UPDATE',
        node: {
          rel_path: 'Finance/Q4/Salaries.xlsx',
          name: 'Salaries.xlsx',
          is_dir: false,
          size: 10,
          sha256: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
          owner_uuid: idA.uuid,
          perm_mode: 'public',
          version: (beforeNodeA.version || 1) + 50,
          lamport_ts: dbB.nextLamportTs() + 500,
          updated_at: Date.now(),
        },
      });

      const rejectLog = await waitFor(
        () =>
          dbA
            .getAuditLogs({ targetPath: 'Finance/Q4/Salaries.xlsx', limit: 20 })
            .find((l) => l.event_type === 'remote_write_rejected'),
        { desc: 'Peer A rejects and audits tampered VAULT_FILE_UPDATE' }
      );
      assert(rejectLog);
      assert.strictEqual(
        fs.readFileSync(path.join(vaultA.filesDir, 'Finance', 'Q4', 'Salaries.xlsx'), 'utf8'),
        'CONFIDENTIAL_Q4_SALARIES_DATA'
      );
      assert.strictEqual(dbA.getVaultNode('Finance/Q4/Salaries.xlsx').version, beforeNodeA.version);

      // Password unlock grants full access
      const wrongUnlock = meshB.verifyAndUnlockFolder('Finance', 'wrong-pass', unlockedB);
      assert.strictEqual(wrongUnlock.ok, false);

      const goodUnlock = meshB.verifyAndUnlockFolder('Finance', 'fin-password-99', unlockedB);
      assert.strictEqual(goodUnlock.ok, true);

      const listAllowed = meshB.listDirectory('Finance/Q4', idB.uuid, unlockedB);
      assert.strictEqual(listAllowed.ok, true);
      assert(listAllowed.items.some((n) => n.rel_path === 'Finance/Q4/Salaries.xlsx'));

      const searchAllowed = meshB.searchVault('Salaries', idB.uuid, unlockedB);
      assert(searchAllowed.some((n) => n.rel_path === 'Finance/Q4/Salaries.xlsx'));

      const openAllowed = await sandboxB.openVaultFile('Finance/Q4/Salaries.xlsx', {
        actorUuid: idB.uuid,
        unlockedSet: unlockedB,
      });
      assert.strictEqual(openAllowed.ok, true);
      await sandboxB.closeSession(openAllowed.sessionId);
      unlockedB.clear();
    });

    // -------------------------------------------------------------------------
    // 11. Offline Password Recovery (Peer A offline -> Peer B recovers via Q&A AND Recovery Key)
    // -------------------------------------------------------------------------
    await runStep('11. Offline Password Recovery (Security Q&A + 12-char Master Recovery Key)', async () => {
      await meshA.stop();
      await waitFor(() => meshB.getStatus().onlineCount === 0, { desc: 'Peer A offline for recovery test' });

      const recInfo = meshB.getFolderRecoveryInfo('Finance');
      assert.strictEqual(recInfo.ownerUuid, idA.uuid);
      assert.strictEqual(recInfo.securityQuestion, 'First pet?');
      assert.strictEqual(recInfo.hasSecurityQA, true);
      assert.strictEqual(recInfo.hasRecoveryKey, true);
      assert.strictEqual(recInfo.isLocalOwner, false);

      const badQa = meshB.recoverFolderPassword('Finance', {
        method: 'security_qa',
        answerOrKey: 'WrongAnswer',
        newPassword: 'pw1',
      });
      assert.strictEqual(badQa.ok, false);

      // Recover offline via Security Q&A
      const recQa = meshB.recoverFolderPassword('Finance', {
        method: 'security_qa',
        answerOrKey: '  fluffy ',
        newPassword: 'recovered-qa-password',
      });
      assert.strictEqual(recQa.ok, true);
      assert.strictEqual(meshB.verifyAndUnlockFolder('Finance', 'fin-password-99', new Set()).ok, false);
      assert.strictEqual(meshB.verifyAndUnlockFolder('Finance', 'recovered-qa-password', new Set()).ok, true);

      // Recover offline via 12-char Master Recovery Key
      const recKey = meshB.recoverFolderPassword('Finance', {
        method: 'recovery_key',
        answerOrKey: idA.master_recovery_key.toLowerCase(),
        newPassword: 'recovered-key-password',
      });
      assert.strictEqual(recKey.ok, true);
      assert.strictEqual(meshB.verifyAndUnlockFolder('Finance', 'recovered-qa-password', new Set()).ok, false);
      assert.strictEqual(meshB.verifyAndUnlockFolder('Finance', 'recovered-key-password', new Set()).ok, true);

      await meshA.start();
      await waitFor(() => meshA.getStatus().onlineCount >= 1 && meshB.getStatus().onlineCount >= 1, {
        desc: 'Peer A back online',
      });
    });

    // -------------------------------------------------------------------------
    // 12. Effective-ACL Isolated Trash
    // -------------------------------------------------------------------------
    await runStep('12. Effective-ACL Isolated Trash (hidden from unauthorized, non-owner denied, owner succeeds)', async () => {
      const trashItem = meshA.deleteToTrash('Finance/Q4/Salaries.xlsx', idA.uuid, unlockedA);
      assert.strictEqual(trashItem.original_rel_path, 'Finance/Q4/Salaries.xlsx');

      await waitFor(
        () => dbB.getTrashItem(trashItem.id) && !dbB.getVaultNode('Finance/Q4/Salaries.xlsx'),
        { desc: 'Trashed item synced to Peer B' }
      );

      // Unauthorized Peer B cannot see it in Trash
      const visibleEmpty = meshB.listTrash(idB.uuid, new Set());
      assert.strictEqual(
        visibleEmpty.some((t) => t.id === trashItem.id),
        false,
        'Unauthorized peer must not see protected Trash item'
      );

      // Non-owner Peer B denied Restore and Delete Forever
      assert.throws(
        () => meshB.restoreFromTrash(trashItem.id, idB.uuid),
        (err) => err.code === 'FORBIDDEN'
      );
      assert.throws(
        () => meshB.deleteTrashForever(trashItem.id, idB.uuid),
        (err) => err.code === 'FORBIDDEN'
      );

      // Owner Peer A restores successfully
      const restoreRes = meshA.restoreFromTrash(trashItem.id, idA.uuid);
      assert.strictEqual(restoreRes.ok, true);
      assert.strictEqual(restoreRes.restoredPath, 'Finance/Q4/Salaries.xlsx');
      await waitFor(
        () =>
          dbB.getVaultNode('Finance/Q4/Salaries.xlsx') &&
          fs.existsSync(path.join(vaultB.filesDir, 'Finance', 'Q4', 'Salaries.xlsx')),
        { desc: 'Restored Salaries.xlsx synced back to Peer B' }
      );

      // Owner Peer A deletes again and permanently purges
      const trashItem2 = meshA.deleteToTrash('Finance/Q4/Salaries.xlsx', idA.uuid, unlockedA);
      await waitFor(() => dbB.getTrashItem(trashItem2.id), { desc: 'Second trash item synced to B' });

      const purgeRes = meshA.deleteTrashForever(trashItem2.id, idA.uuid);
      assert.strictEqual(purgeRes.ok, true);
      assert.strictEqual(dbA.getTrashItem(trashItem2.id), null);
      assert(!fs.existsSync(path.join(vaultA.trashDir, trashItem2.id)));
      await waitFor(() => dbB.getTrashItem(trashItem2.id) === null, { desc: 'Trash purge synced to Peer B' });
    });

    // -------------------------------------------------------------------------
    // 13. Mobile Companion (mobileServer.js)
    // -------------------------------------------------------------------------
    await runStep('13. Mobile Companion (QR, 401 auth, bootstrap, vault list/unlock, message, save-to-vault, WS push, rotateToken)', async () => {
      // Create a Peer-B-owned locked folder synced to Peer A so Peer A's MobileServer enforces lock -> unlock
      meshB.createFolder('', 'BoardPrivate', idB.uuid, unlockedB);
      meshB.updateFolderPermissions('BoardPrivate', { permMode: 'private', password: 'board-secret' }, idB.uuid);
      const boardDocSrc = path.join(tempWorkDir, 'BoardMinutes.txt');
      fs.writeFileSync(boardDocSrc, 'Board Q4 Minutes');
      await sandboxB.importOsPathsToVault([boardDocSrc], 'BoardPrivate', 'overwrite', idB.uuid, unlockedB);

      await waitFor(
        () =>
          dbA.getVaultNode('BoardPrivate/BoardMinutes.txt') &&
          fs.existsSync(path.join(vaultA.filesDir, 'BoardPrivate', 'BoardMinutes.txt')),
        { desc: 'Peer B private BoardPrivate synced to Peer A' }
      );

      mobileA = new MobileServer({
        db: dbA,
        meshNetwork: meshA,
        sandboxManager: sandboxA,
        vaultPaths: vaultA,
        port: 0,
      });
      const mobilePort = await mobileA.start();
      mobilePortA = mobilePort;

      // Pairing & QR
      const pairing = await mobileA.getPairingInfo();
      assert.strictEqual(pairing.ok, true);
      assert(pairing.qrDataUrl.startsWith('data:image/png;base64,'), 'QR data URL must be a valid PNG data URI');
      assert(pairing.primaryUrl.includes(`token=${mobileA.sessionToken}`));

      // Unauthenticated 401 rejections
      const unauthNoTok = await httpRequest(mobilePort, 'GET', '/api/bootstrap');
      assert.strictEqual(unauthNoTok.status, 401);
      const unauthBadTok = await httpRequest(mobilePort, 'GET', '/api/bootstrap', { token: 'invalid-token' });
      assert.strictEqual(unauthBadTok.status, 401);

      const badWsStatus = await new Promise((resolve) => {
        const wsBad = new WebSocket(`ws://127.0.0.1:${mobilePort}/ws?token=invalid-token`);
        wsBad.on('unexpected-response', (_req, res) => resolve(res.statusCode));
        wsBad.on('error', () => resolve(401));
      });
      assert.strictEqual(badWsStatus, 401);

      const tok = mobileA.sessionToken;

      // Authenticated /api/bootstrap
      const bootRes = await httpRequest(mobilePort, 'GET', '/api/bootstrap', { token: tok });
      assert.strictEqual(bootRes.status, 200);
      assert.strictEqual(bootRes.data.ok, true);
      assert.strictEqual(bootRes.data.identity.uuid, idA.uuid);
      assert(Array.isArray(bootRes.data.conversations));

      // Authenticated /api/vault/list & /api/vault/preview (locked before unlock) + /api/vault/unlock
      const lockedList = await httpRequest(mobilePort, 'GET', '/api/vault/list?path=BoardPrivate', { token: tok });
      assert.strictEqual(lockedList.status, 403);
      assert.strictEqual(lockedList.data.code, 'LOCKED');

      const lockedPreview = await httpRequest(mobilePort, 'GET', '/api/vault/preview?path=BoardPrivate/BoardMinutes.txt', { token: tok });
      assert.strictEqual(lockedPreview.status, 403);
      assert.strictEqual(lockedPreview.data.code, 'LOCKED');

      const unlockRes = await httpRequest(mobilePort, 'POST', '/api/vault/unlock', {
        token: tok,
        body: { relPath: 'BoardPrivate', password: 'board-secret' },
      });
      assert.strictEqual(unlockRes.status, 200);
      assert.strictEqual(unlockRes.data.ok, true);

      const unlockedList = await httpRequest(mobilePort, 'GET', '/api/vault/list?path=BoardPrivate', { token: tok });
      assert.strictEqual(unlockedList.status, 200);
      assert(unlockedList.data.items.some((i) => i.rel_path === 'BoardPrivate/BoardMinutes.txt'));

      const unlockedPreview = await httpRequest(mobilePort, 'GET', '/api/vault/preview?path=BoardPrivate/BoardMinutes.txt', { token: tok });
      assert.strictEqual(unlockedPreview.status, 200);
      assert.strictEqual(unlockedPreview.data.text, 'Board Q4 Minutes');

      // WebSocket live event push + send chat message
      const wsEvents = [];
      let wsClosedCode = null;
      const mobileWs = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${mobilePort}/ws?token=${tok}`);
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
        ws.on('message', (raw) => {
          try {
            wsEvents.push(JSON.parse(raw.toString('utf8')));
          } catch (_) {}
        });
        ws.on('close', (code) => {
          wsClosedCode = code;
        });
      });

      const sendMsgRes = await httpRequest(mobilePort, 'POST', '/api/messages', {
        token: tok,
        body: { conversationId: dmConv.id, type: 'text', body: 'Hello from Mobile PWA!' },
      });
      assert.strictEqual(sendMsgRes.status, 200);
      assert.strictEqual(sendMsgRes.data.ok, true);
      await waitFor(
        () => dbB.getMessageById(sendMsgRes.data.message.id)?.body === 'Hello from Mobile PWA!',
        { desc: 'Mobile-sent chat message synced to Peer B' }
      );

      // Peer B sends reply -> verify Mobile WS receives live push
      meshB.sendChatMessage({
        conversationId: dmConv.id,
        type: 'text',
        body: 'Live push back to Mobile!',
      });
      await waitFor(
        () => wsEvents.some((e) => e.event === 'chat:message' && e.data?.body === 'Live push back to Mobile!'),
        { desc: 'Mobile WebSocket receives live chat:message push' }
      );

      // Save received attachment to Vault via /api/chat/save-to-vault
      const mobileSaveSrc = path.join(tempWorkDir, 'MobileInvoice.txt');
      fs.writeFileSync(mobileSaveSrc, 'Invoice from Peer B');
      const attFromB = await sandboxB.prepareDirectChatAttachment(mobileSaveSrc);
      const bMsg = meshB.sendChatMessage({
        conversationId: dmConv.id,
        type: 'file',
        body: 'Invoice attached',
        attachment: attFromB,
      });
      await waitFor(() => dbA.getMessageById(bMsg.id), { desc: 'Peer A receives attachment from Peer B' });
      await meshA.ensureChatBlobAvailable(attFromB.blobId, attFromB.fileName, idB.uuid);

      const saveVaultMobile = await httpRequest(mobilePort, 'POST', '/api/chat/save-to-vault', {
        token: tok,
        body: {
          attachment: attFromB,
          targetVaultFolder: 'Shared',
          conflictStrategy: 'keep_both',
        },
      });
      assert.strictEqual(saveVaultMobile.status, 200);
      assert.strictEqual(saveVaultMobile.data.ok, true);
      assert.strictEqual(
        fs.readFileSync(path.join(vaultA.filesDir, saveVaultMobile.data.relPath), 'utf8'),
        'Invoice from Peer B'
      );

      // Token rotation revokes old token & closes old WS
      const rotated = await mobileA.rotateToken();
      assert.notStrictEqual(mobileA.sessionToken, tok);
      assert(rotated.primaryUrl.includes(mobileA.sessionToken));

      await waitFor(() => wsClosedCode === 4001, { desc: 'old mobile WS closed on rotateToken' });
      try { mobileWs.terminate(); } catch (_) {}

      const oldTokCheck = await httpRequest(mobilePort, 'GET', '/api/bootstrap', { token: tok });
      assert.strictEqual(oldTokCheck.status, 401);

      const newTokCheck = await httpRequest(mobilePort, 'GET', '/api/bootstrap', { token: mobileA.sessionToken });
      assert.strictEqual(newTokCheck.status, 200);
    });

    // -------------------------------------------------------------------------
    // 14. PC Account PIN + Offline PC Account Roaming
    // -------------------------------------------------------------------------
    await runStep('14. PC Account PIN + Offline PC Account Roaming (accessing chats & private folder)', async () => {
      mobileB = new MobileServer({
        db: dbB,
        meshNetwork: meshB,
        sandboxManager: sandboxB,
        vaultPaths: vaultB,
        port: 0,
      });
      mobilePortB = await mobileB.start();

      // Add a confidential file in Alice's private /Finance folder and sync to Peer B
      const budgetSrc = path.join(tempWorkDir, 'Budget2026.txt');
      fs.writeFileSync(budgetSrc, 'ALICE_CONFIDENTIAL_BUDGET_2026');
      const impBudget = await sandboxA.importOsPathsToVault([budgetSrc], 'Finance', 'overwrite', idA.uuid, unlockedA);
      assert.strictEqual(impBudget.ok, true);

      await waitFor(
        () =>
          dbB.getVaultNode('Finance/Budget2026.txt') &&
          fs.existsSync(path.join(vaultB.filesDir, 'Finance', 'Budget2026.txt')),
        { desc: 'Finance/Budget2026.txt synced to Peer B' }
      );

      // Alice sets her PC Account PIN on PC A and broadcasts profile update
      idA = dbA.updateLocalPin('4829');
      assert.strictEqual(idA.has_pin, true);
      meshA.broadcastProfileUpdate();

      await waitFor(
        () => Boolean(dbB.getPeer(idA.uuid)?.pin_hash),
        { desc: 'Alice PIN hash synced to Peer B' }
      );

      // Public accounts listing exposes neither hashes nor desktop security_question
      const accRes = await httpRequest(mobilePortB, 'GET', '/api/auth/accounts');
      assert.strictEqual(accRes.status, 200);
      assert.strictEqual(accRes.data.ok, true);
      const aliceAcc = accRes.data.accounts.find((a) => a.uuid === idA.uuid);
      assert(aliceAcc, 'Alice account listed on PC B portal');
      assert.strictEqual(aliceAcc.device_type, 'desktop');
      assert.strictEqual(aliceAcc.has_pin, true);
      assert.strictEqual(aliceAcc.security_question, '');
      assert.strictEqual(aliceAcc.pin_hash, undefined);
      assert.strictEqual(aliceAcc.security_answer_hash, undefined);
      assert.strictEqual(aliceAcc.recovery_key_hash, undefined);

      // Stop Peer A completely (Alice's PC goes offline)
      await mobileA.stop();
      mobileA = null;
      await meshA.stop();
      await waitFor(() => meshB.getStatus().onlineCount === 0, { desc: 'Peer B detects Peer A offline' });

      // Invalid PIN rejected with 401
      const badPinLogin = await httpRequest(mobilePortB, 'POST', '/api/auth/login', {
        body: { uuid: idA.uuid, pin: '0000' },
      });
      assert.strictEqual(badPinLogin.status, 401);
      assert.strictEqual(badPinLogin.data.code, 'INVALID_PIN');

      // Account without PIN rejected with 403 PIN_NOT_SET
      const noPinLogin = await httpRequest(mobilePortB, 'POST', '/api/auth/login', {
        body: { uuid: idB.uuid, pin: '1234' },
      });
      assert.strictEqual(noPinLogin.status, 403);
      assert.strictEqual(noPinLogin.data.code, 'PIN_NOT_SET');

      // Valid PIN logs Alice into PC B's portal
      const aliceLogin = await httpRequest(mobilePortB, 'POST', '/api/auth/login', {
        body: { uuid: idA.uuid, pin: '4829' },
      });
      assert.strictEqual(aliceLogin.status, 200);
      assert.strictEqual(aliceLogin.data.ok, true);
      assert.strictEqual(aliceLogin.data.mode, 'portal');
      assert.strictEqual(aliceLogin.data.identity.uuid, idA.uuid);
      const alicePortalTok = aliceLogin.data.token;

      // Bootstrap & read chats while PC A is offline
      const aliceBoot = await httpRequest(mobilePortB, 'GET', '/api/bootstrap', { token: alicePortalTok });
      assert.strictEqual(aliceBoot.status, 200);
      assert.strictEqual(aliceBoot.data.mode, 'portal');
      assert.strictEqual(aliceBoot.data.identity.uuid, idA.uuid);
      assert(aliceBoot.data.conversations.some((c) => c.id === dmConv.id), 'Alice sees her DM conversation on PC B');
      assert(aliceBoot.data.peers.some((p) => p.uuid === idB.uuid), 'Alice sees host PC B in peers');
      assert(!aliceBoot.data.peers.some((p) => p.uuid === idA.uuid), 'Peers list excludes actor self');

      const aliceMsgs = await httpRequest(mobilePortB, 'GET', `/api/messages/${encodeURIComponent(dmConv.id)}`, {
        token: alicePortalTok,
      });
      assert.strictEqual(aliceMsgs.status, 200);
      assert(aliceMsgs.data.messages.some((m) => m.body === 'Hello Bob (edited)'), 'Alice reads synced DM history');

      // Alice accesses her own private /Finance folder WITHOUT needing folder password unlock
      const finListAlice = await httpRequest(mobilePortB, 'GET', '/api/vault/list?path=Finance', {
        token: alicePortalTok,
      });
      assert.strictEqual(finListAlice.status, 200);
      assert(finListAlice.data.items.some((i) => i.rel_path === 'Finance/Budget2026.txt'));

      const finPreviewAlice = await httpRequest(
        mobilePortB,
        'GET',
        '/api/vault/preview?path=Finance%2FBudget2026.txt',
        { token: alicePortalTok }
      );
      assert.strictEqual(finPreviewAlice.status, 200);
      assert.strictEqual(finPreviewAlice.data.text, 'ALICE_CONFIDENTIAL_BUDGET_2026');

      // Bob on the exact same PC B is still locked out of /Finance
      const finListBob = await httpRequest(mobilePortB, 'GET', '/api/vault/list?path=Finance', {
        token: mobileB.sessionToken,
      });
      assert.strictEqual(finListBob.status, 403);
      assert.strictEqual(finListBob.data.code, 'LOCKED');

      // Alice logs out of PC B's portal -> token revoked
      const aliceLogout = await httpRequest(mobilePortB, 'POST', '/api/auth/logout', {
        token: alicePortalTok,
      });
      assert.strictEqual(aliceLogout.status, 200);
      const afterLogoutBoot = await httpRequest(mobilePortB, 'GET', '/api/bootstrap', { token: alicePortalTok });
      assert.strictEqual(afterLogoutBoot.status, 401);

      // Bring Peer A back online for subsequent suites
      await meshA.start();
      mobileA = new MobileServer({
        db: dbA,
        meshNetwork: meshA,
        sandboxManager: sandboxA,
        vaultPaths: vaultA,
        port: 0,
      });
      mobilePortA = await mobileA.start();
      await waitFor(
        () => meshA.getStatus().onlineCount >= 1 && meshB.getStatus().onlineCount >= 1,
        { desc: 'Peer A and Peer B reconnected after Suite 14' }
      );
    });

    // -------------------------------------------------------------------------
    // 15. Standalone Mobile Accounts + Cross-Gateway DM + Privacy Isolation + Roam
    // -------------------------------------------------------------------------
    let mobile1Uuid;
    let mobile2Uuid;
    let mobile1RecoveryCode;
    let dmM1M2Id;
    await runStep('15. Standalone Mobile Accounts + Cross-Gateway DM + Privacy Isolation + Logout & Roam', async () => {
      // Register M1 on Gateway A
      const regM1 = await httpRequest(mobilePortA, 'POST', '/api/auth/register', {
        body: {
          name: 'Sara Phone',
          avatar: 'color:#4f46e5',
          pin: '1122',
          securityQuestion: 'Favorite color?',
          securityAnswer: 'Emerald',
        },
      });
      assert.strictEqual(regM1.status, 200);
      assert.strictEqual(regM1.data.ok, true);
      assert.strictEqual(regM1.data.mode, 'portal');
      assert(RECOVERY_CODE_RE.test(regM1.data.recoveryCode), 'Must generate 6-char recoveryCode');
      assert.strictEqual(regM1.data.identity.device_type, 'mobile');
      mobile1Uuid = regM1.data.identity.uuid;
      mobile1RecoveryCode = regM1.data.recoveryCode;
      let tokM1 = regM1.data.token;

      // Register M2 on Gateway B
      const regM2 = await httpRequest(mobilePortB, 'POST', '/api/auth/register', {
        body: {
          name: 'Omar Phone',
          avatar: 'color:#10b981',
          pin: '3344',
          securityQuestion: 'Hometown?',
          securityAnswer: 'Alexandria',
        },
      });
      assert.strictEqual(regM2.status, 200);
      mobile2Uuid = regM2.data.identity.uuid;
      const tokM2 = regM2.data.token;

      // Wait until M1 and M2 are synced across both PCs
      await waitFor(
        () =>
          dbB.getPeer(mobile1Uuid)?.device_type === 'mobile' &&
          dbA.getPeer(mobile2Uuid)?.device_type === 'mobile',
        { desc: 'Mobile accounts synced across PC A and PC B' }
      );

      // Connect WebSockets for M1 (Gateway A), M2 (Gateway B), and Alice (Gateway A linked)
      const eventsM2 = [];
      const eventsAlice = [];
      const wsM1 = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${mobilePortA}/ws?token=${tokM1}`);
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });
      const wsM2 = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${mobilePortB}/ws?token=${tokM2}`);
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
        ws.on('message', (raw) => {
          try { eventsM2.push(JSON.parse(raw.toString('utf8'))); } catch (_) {}
        });
      });
      const wsAlice = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${mobilePortA}/ws?token=${mobileA.sessionToken}`);
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
        ws.on('message', (raw) => {
          try { eventsAlice.push(JSON.parse(raw.toString('utf8'))); } catch (_) {}
        });
      });

      // M1 starts DM with M2 and sends private message
      const dmCreateRes = await httpRequest(mobilePortA, 'POST', '/api/conversations/dm', {
        token: tokM1,
        body: { peerUuid: mobile2Uuid },
      });
      assert.strictEqual(dmCreateRes.status, 200);
      dmM1M2Id = dmCreateRes.data.conversation.id;

      const sendM1 = await httpRequest(mobilePortA, 'POST', '/api/messages', {
        token: tokM1,
        body: { conversationId: dmM1M2Id, type: 'text', body: 'Private mobile greeting' },
      });
      assert.strictEqual(sendM1.status, 200);
      const msgM1Id = sendM1.data.message.id;

      // M2 receives live chat:message push over Gateway B WS
      await waitFor(
        () => eventsM2.some((e) => e.event === 'chat:message' && e.data?.id === msgM1Id),
        { desc: 'M2 receives cross-gateway mobile message via WS' }
      );

      // M1 edits message -> synced to M2
      const editM1 = await httpRequest(mobilePortA, 'PUT', `/api/messages/${msgM1Id}`, {
        token: tokM1,
        body: { body: 'Private mobile greeting (edited)' },
      });
      assert.strictEqual(editM1.status, 200);
      await waitFor(
        () => eventsM2.some((e) => e.event === 'chat:edit' && e.data?.body === 'Private mobile greeting (edited)'),
        { desc: 'M2 receives gateway-relayed chat:edit' }
      );

      // M2 reacts ❤️ -> synced back to M1
      const reactM2 = await httpRequest(mobilePortB, 'POST', `/api/messages/${msgM1Id}/reaction`, {
        token: tokM2,
        body: { emoji: '❤️' },
      });
      assert.strictEqual(reactM2.status, 200);
      await waitFor(
        () => dbA.getMessageById(msgM1Id)?.reactions?.some((r) => r.peer_uuid === mobile2Uuid && r.emoji === '❤️'),
        { desc: 'Reaction synced from M2 (PC B) to PC A' }
      );

      // M1 sends & deletes a second message -> synced to M2
      const sendM1Temp = await httpRequest(mobilePortA, 'POST', '/api/messages', {
        token: tokM1,
        body: { conversationId: dmM1M2Id, type: 'text', body: 'Temp mobile secret' },
      });
      const msgTempId = sendM1Temp.data.message.id;
      await waitFor(() => dbB.getMessageById(msgTempId), { desc: 'Second mobile msg replicated to PC B' });

      const delM1 = await httpRequest(mobilePortA, 'DELETE', `/api/messages/${msgTempId}`, {
        token: tokM1,
      });
      assert.strictEqual(delM1.status, 200);
      await waitFor(
        () => Boolean(dbB.getMessageById(msgTempId)?.deleted_at),
        { desc: 'Gateway-relayed soft delete synced to PC B' }
      );

      // STRICT DESKTOP PRIVACY ISOLATION CHECKS
      assert.strictEqual(
        dbA.getConversations(idA.uuid).some((c) => c.id === dmM1M2Id),
        false,
        'Desktop Alice must NOT see M1<->M2 private conversation'
      );
      assert.strictEqual(
        dbB.getConversations(idB.uuid).some((c) => c.id === dmM1M2Id),
        false,
        'Desktop Bob must NOT see M1<->M2 private conversation'
      );
      assert.strictEqual(
        dbA.getMessages(dmM1M2Id, { actorUuid: idA.uuid }).length,
        0,
        'dbA.getMessages for Alice must return 0 private mobile messages'
      );
      assert.strictEqual(
        dbB.getMessages(dmM1M2Id, { actorUuid: idB.uuid }).length,
        0,
        'dbB.getMessages for Bob must return 0 private mobile messages'
      );
      assert.strictEqual(
        eventsAlice.some((e) => e.event?.startsWith('chat:') && (e.data?.conversation_id === dmM1M2Id || e.data?.conversationId === dmM1M2Id)),
        false,
        'Alice WS must receive ZERO chat:* events for M1<->M2 conversation'
      );
      const aliceSpyRes = await httpRequest(mobilePortA, 'GET', `/api/messages/${encodeURIComponent(dmM1M2Id)}`, {
        token: mobileA.sessionToken,
      });
      assert.strictEqual(aliceSpyRes.status, 403, 'Non-member Alice cannot read M1<->M2 messages via REST');

      // M1 logs out of Gateway A and roams to Gateway B, recovering 100% of chats
      const logoutM1 = await httpRequest(mobilePortA, 'POST', '/api/auth/logout', { token: tokM1 });
      assert.strictEqual(logoutM1.status, 200);
      try { wsM1.terminate(); } catch (_) {}
      try { wsM2.terminate(); } catch (_) {}
      try { wsAlice.terminate(); } catch (_) {}

      await waitFor(
        () => dbB.getPeer(mobile1Uuid)?.status === 'offline',
        { desc: 'M1 marked offline on PC B after logout on PC A' }
      );

      const roamLoginM1 = await httpRequest(mobilePortB, 'POST', '/api/auth/login', {
        body: { uuid: mobile1Uuid, pin: '1122' },
      });
      assert.strictEqual(roamLoginM1.status, 200);
      tokM1 = roamLoginM1.data.token;

      const bootM1OnB = await httpRequest(mobilePortB, 'GET', '/api/bootstrap', { token: tokM1 });
      assert.strictEqual(bootM1OnB.status, 200);
      assert(bootM1OnB.data.conversations.some((c) => c.id === dmM1M2Id));

      const msgsM1OnB = await httpRequest(mobilePortB, 'GET', `/api/messages/${encodeURIComponent(dmM1M2Id)}`, {
        token: tokM1,
      });
      assert.strictEqual(msgsM1OnB.status, 200);
      assert.strictEqual(msgsM1OnB.data.messages.length, 2);
      assert.strictEqual(msgsM1OnB.data.messages[0].body, 'Private mobile greeting (edited)');
      assert(msgsM1OnB.data.messages[0].reactions.some((r) => r.emoji === '❤️'));
      assert(Boolean(msgsM1OnB.data.messages[1].deleted_at));

      await httpRequest(mobilePortB, 'POST', '/api/auth/logout', { token: tokM1 });
      await httpRequest(mobilePortB, 'POST', '/api/auth/logout', { token: tokM2 });
    });

    // -------------------------------------------------------------------------
    // 16. Offline Forgot PIN Recovery (security_qa + 6-char recovery_code)
    // -------------------------------------------------------------------------
    await runStep('16. Offline Forgot PIN Recovery (security_qa + 6-char recovery_code) + cross-PC sync', async () => {
      // Desktop account recovery-info returns 400
      const deskRecInfo = await httpRequest(mobilePortB, 'GET', `/api/auth/recovery-info/${idA.uuid}`);
      assert.strictEqual(deskRecInfo.status, 400);

      // Mobile account recovery-info returns metadata
      const mobRecInfo = await httpRequest(mobilePortB, 'GET', `/api/auth/recovery-info/${mobile1Uuid}`);
      assert.strictEqual(mobRecInfo.status, 200);
      assert.strictEqual(mobRecInfo.data.ok, true);
      assert.strictEqual(mobRecInfo.data.device_type, 'mobile');
      assert.strictEqual(mobRecInfo.data.securityQuestion, 'Favorite color?');
      assert.strictEqual(mobRecInfo.data.hasSecurityQA, true);
      assert.strictEqual(mobRecInfo.data.hasRecoveryCode, true);

      // Wrong security answer returns 403 INVALID_CREDENTIALS
      const badQaRes = await httpRequest(mobilePortB, 'POST', '/api/auth/recover-pin', {
        body: {
          uuid: mobile1Uuid,
          method: 'security_qa',
          answerOrCode: 'WrongColor',
          newPin: '5566',
        },
      });
      assert.strictEqual(badQaRes.status, 403);
      assert.strictEqual(badQaRes.data.code, 'INVALID_CREDENTIALS');

      // Recover PIN via security_qa on PC B
      const qaRecRes = await httpRequest(mobilePortB, 'POST', '/api/auth/recover-pin', {
        body: {
          uuid: mobile1Uuid,
          method: 'security_qa',
          answerOrCode: '  EMERALD  ',
          newPin: '5566',
        },
      });
      assert.strictEqual(qaRecRes.status, 200);
      assert.strictEqual(qaRecRes.data.ok, true);
      assert.strictEqual(qaRecRes.data.mode, 'portal');
      await httpRequest(mobilePortB, 'POST', '/api/auth/logout', { token: qaRecRes.data.token });

      // Wait for updated PIN hash to sync back to PC A
      await waitFor(
        () => dbA.getPeer(mobile1Uuid)?.pin_hash === dbB.getPeer(mobile1Uuid)?.pin_hash,
        { desc: 'Recovered PIN hash synced from PC B to PC A' }
      );

      // Old PIN fails, new PIN works on PC A
      const oldPinFail = await httpRequest(mobilePortA, 'POST', '/api/auth/login', {
        body: { uuid: mobile1Uuid, pin: '1122' },
      });
      assert.strictEqual(oldPinFail.status, 401);

      const newPinOk = await httpRequest(mobilePortA, 'POST', '/api/auth/login', {
        body: { uuid: mobile1Uuid, pin: '5566' },
      });
      assert.strictEqual(newPinOk.status, 200);
      await httpRequest(mobilePortA, 'POST', '/api/auth/logout', { token: newPinOk.data.token });

      // Recover PIN via 6-char recovery_code on PC A (case-insensitive)
      const codeRecRes = await httpRequest(mobilePortA, 'POST', '/api/auth/recover-pin', {
        body: {
          uuid: mobile1Uuid,
          method: 'recovery_code',
          answerOrCode: mobile1RecoveryCode.toLowerCase(),
          newPin: '7788',
        },
      });
      assert.strictEqual(codeRecRes.status, 200);
      assert.strictEqual(codeRecRes.data.ok, true);
      await httpRequest(mobilePortA, 'POST', '/api/auth/logout', { token: codeRecRes.data.token });

      await waitFor(
        () => dbB.getPeer(mobile1Uuid)?.pin_hash === dbA.getPeer(mobile1Uuid)?.pin_hash,
        { desc: 'Recovery-code PIN hash synced from PC A to PC B' }
      );

      const verifyOnB = await httpRequest(mobilePortB, 'POST', '/api/auth/login', {
        body: { uuid: mobile1Uuid, pin: '7788' },
      });
      assert.strictEqual(verifyOnB.status, 200);
      await httpRequest(mobilePortB, 'POST', '/api/auth/logout', { token: verifyOnB.data.token });
    });

    // -------------------------------------------------------------------------
    // 17. Dual-Tab getPairingInfo() + REST Message Edit/Delete Owner vs 403 Non-Owner
    // -------------------------------------------------------------------------
    await runStep('17. Dual-Tab getPairingInfo() (quickLink vs portal) + REST Edit/Delete Ownership Checks', async () => {
      const pairing = await mobileA.getPairingInfo();
      assert.strictEqual(pairing.ok, true);
      assert(pairing.primaryUrl.includes(`?mode=linked&token=${mobileA.sessionToken}`));
      assert(pairing.qrDataUrl.startsWith('data:image/png;base64,'));
      assert(pairing.quickLink && pairing.quickLink.primaryUrl.includes(`?mode=linked&token=${mobileA.sessionToken}`));
      assert(pairing.quickLink.qrDataUrl.startsWith('data:image/png;base64,'));
      assert(Array.isArray(pairing.quickLink.adapters) && pairing.quickLink.adapters.length >= 1);

      assert(pairing.portal && pairing.portal.primaryUrl.includes('?mode=portal'));
      assert(!pairing.portal.primaryUrl.includes('token='), 'Portal URL must NOT embed a session token');
      assert(pairing.portal.qrDataUrl.startsWith('data:image/png;base64,'));
      assert(
        Array.isArray(pairing.portal.adapters) &&
          pairing.portal.adapters.every((a) => a.url.includes('?mode=portal') && !a.url.includes('token=')),
        'All portal adapter URLs must omit token'
      );

      const iconRes = await httpRequest(mobilePortA, 'GET', '/icon.svg');
      assert.strictEqual(iconRes.status, 200);
      assert(iconRes.raw.includes('<svg'));

      const manifestRes = await httpRequest(mobilePortA, 'GET', '/manifest.json');
      assert.strictEqual(manifestRes.status, 200);
      assert.strictEqual(manifestRes.data.name, 'TwinSync Pro');
      assert.strictEqual(manifestRes.data.short_name, 'TwinSync');

      // REST Edit/Delete owner vs 403 non-owner checks
      const loginM1 = await httpRequest(mobilePortA, 'POST', '/api/auth/login', {
        body: { uuid: mobile1Uuid, pin: '7788' },
      });
      const loginM2 = await httpRequest(mobilePortB, 'POST', '/api/auth/login', {
        body: { uuid: mobile2Uuid, pin: '3344' },
      });
      const tok1 = loginM1.data.token;
      const tok2 = loginM2.data.token;

      const sent = await httpRequest(mobilePortA, 'POST', '/api/messages', {
        token: tok1,
        body: { conversationId: dmM1M2Id, type: 'text', body: 'Owner message only' },
      });
      assert.strictEqual(sent.status, 200);
      const targetMsgId = sent.data.message.id;

      await waitFor(() => dbB.getMessageById(targetMsgId), { desc: 'Owner check message synced to PC B' });

      // Non-owner M2 denied edit & delete with 403
      const hijackEdit = await httpRequest(mobilePortB, 'PUT', `/api/messages/${targetMsgId}`, {
        token: tok2,
        body: { body: 'Tampered by M2' },
      });
      assert.strictEqual(hijackEdit.status, 403);

      const hijackDelete = await httpRequest(mobilePortB, 'DELETE', `/api/messages/${targetMsgId}`, {
        token: tok2,
      });
      assert.strictEqual(hijackDelete.status, 403);
      assert.strictEqual(dbB.getMessageById(targetMsgId).body, 'Owner message only');

      // Owner M1 succeeds in editing and deleting
      const ownerEdit = await httpRequest(mobilePortA, 'PUT', `/api/messages/${targetMsgId}`, {
        token: tok1,
        body: { body: 'Edited cleanly by M1' },
      });
      assert.strictEqual(ownerEdit.status, 200);
      assert.strictEqual(ownerEdit.data.message.body, 'Edited cleanly by M1');

      const ownerDelete = await httpRequest(mobilePortA, 'DELETE', `/api/messages/${targetMsgId}`, {
        token: tok1,
      });
      assert.strictEqual(ownerDelete.status, 200);
      assert(Boolean(ownerDelete.data.message.deleted_at));

      await httpRequest(mobilePortA, 'POST', '/api/auth/logout', { token: tok1 });
      await httpRequest(mobilePortB, 'POST', '/api/auth/logout', { token: tok2 });
    });

    // -------------------------------------------------------------------------
    // 18. Cross-Subnet Direct IP / Tailscale Peer Connect without UDP Broadcast
    // -------------------------------------------------------------------------
    await runStep('18. Cross-Subnet Direct IP Peer Connect (connectManualPeer without UDP broadcast)', async () => {
      const parsedPlain = parseManualPeerEntry('100.98.94.55');
      assert.deepStrictEqual(parsedPlain, { host: '100.98.94.55', wsPort: 41235, udpPort: 41234 });
      const parsedPortalUrl = parseManualPeerEntry('http://100.98.94.55:41236/?mode=portal');
      assert.deepStrictEqual(parsedPortalUrl, { host: '100.98.94.55', wsPort: 41235, udpPort: 41234 });
      const parsedCustomPort = parseManualPeerEntry('192.168.50.10:49000');
      assert.deepStrictEqual(parsedCustomPort, { host: '192.168.50.10', wsPort: 49000, udpPort: 41234 });
      assert.strictEqual(parseManualPeerEntry('not a valid host!'), null);

      const isolatedVaultA = createTempVault('directA');
      const isolatedVaultB = createTempVault('directB');
      const isolatedDbA = new TwinSyncDatabase(path.join(isolatedVaultA.metaDir, 'twinsync.db'));
      const isolatedDbB = new TwinSyncDatabase(path.join(isolatedVaultB.metaDir, 'twinsync.db'));
      let isolatedMeshA = null;
      let isolatedMeshB = null;

      try {
        const directIdA = isolatedDbA.completeOnboarding({
          displayName: 'Ubuntu-Tailnet',
          securityQuestion: 'Q1',
          securityAnswer: 'A1',
        });
        const directIdB = isolatedDbB.completeOnboarding({
          displayName: 'Windows-Tailnet',
          securityQuestion: 'Q2',
          securityAnswer: 'A2',
        });

        // Disable UDP broadcast & local tailscale polling to simulate separated networks
        isolatedMeshA = new MeshNetwork({
          db: isolatedDbA,
          vaultPaths: isolatedVaultA,
          udpPort: 0,
          wsPort: 0,
          broadcastAddresses: [],
          enableTailscaleDiscovery: false,
          discoveryIntervalMs: 500,
        });
        isolatedMeshB = new MeshNetwork({
          db: isolatedDbB,
          vaultPaths: isolatedVaultB,
          udpPort: 0,
          wsPort: 0,
          broadcastAddresses: [],
          enableTailscaleDiscovery: false,
          discoveryIntervalMs: 500,
        });

        await isolatedMeshA.start();
        await isolatedMeshB.start();
        await sleep(250);

        // Neither peer should be discovered without UDP broadcast or direct connect
        assert.strictEqual(isolatedMeshA.getStatus().onlineCount, 0);
        assert.strictEqual(isolatedMeshB.getStatus().onlineCount, 0);

        const connectRes = await isolatedMeshA.connectManualPeer(`127.0.0.1:${isolatedMeshB.wsPort}`);
        assert.strictEqual(connectRes.ok, true);
        assert.strictEqual(connectRes.connected, true);
        assert.strictEqual(connectRes.manualPeers.length, 1);

        await waitFor(
          () =>
            isolatedDbA.getPeer(directIdB.uuid)?.status === 'online' &&
            isolatedDbB.getPeer(directIdA.uuid)?.status === 'online',
          { desc: 'Both isolated peers online via direct WS connection' }
        );

        // Verify persisted setting & chat sync over direct link
        const savedManual = isolatedDbA.getSetting('manual_peers', []);
        assert.strictEqual(savedManual.length, 1);
        assert.strictEqual(savedManual[0].host, '127.0.0.1');
        assert.strictEqual(savedManual[0].wsPort, isolatedMeshB.wsPort);

        const dm = isolatedDbA.ensureDmConversation(directIdA.uuid, directIdB.uuid);
        const sentMsg = isolatedMeshA.sendChatMessage({
          conversationId: dm.id,
          type: 'text',
          body: 'Tailscale direct ping!',
        });
        await waitFor(() => isolatedDbB.getMessageById(sentMsg.id), {
          desc: 'Chat message synced across direct peer link',
        });

        const remRes = isolatedMeshA.removeManualPeer(`127.0.0.1:${isolatedMeshB.wsPort}`);
        assert.strictEqual(remRes.ok, true);
        assert.strictEqual(remRes.manualPeers.length, 0);
      } finally {
        try { if (isolatedMeshA) await isolatedMeshA.stop(); } catch (_) {}
        try { if (isolatedMeshB) await isolatedMeshB.stop(); } catch (_) {}
        try { isolatedDbA.close(); } catch (_) {}
        try { isolatedDbB.close(); } catch (_) {}
        try { fs.rmSync(isolatedVaultA.vaultRoot, { recursive: true, force: true }); } catch (_) {}
        try { fs.rmSync(isolatedVaultB.vaultRoot, { recursive: true, force: true }); } catch (_) {}
      }
    });

    // -------------------------------------------------------------------------
    // 19. Legacy Mobile UI Removal & Always-Desktop Web Portal Integrity
    // -------------------------------------------------------------------------
    await runStep('19. Legacy Mobile UI Removed & Always-Desktop Web Portal Parity', async () => {
      assert(
        !fs.existsSync(path.join(__dirname, '..', 'src', 'mobile')),
        'src/mobile directory must be permanently deleted'
      );
      const pkgJson = fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8');
      const ciYml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'build-release.yml'), 'utf8');
      assert(!pkgJson.includes('src/mobile'), 'package.json must not bundle src/mobile');
      assert(!ciYml.includes('src/mobile'), 'CI workflow must not check src/mobile/app.js');

      const webAuthSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'WebPortalAuth.jsx'), 'utf8');
      const webBridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'webBridge.js'), 'utf8');
      const i18nSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'i18n.js'), 'utf8');
      assert(!webAuthSrc.includes('switchToMobileUi') && !webAuthSrc.includes('webSwitchToMobile'), 'WebPortalAuth must have NO switchToMobileUi button');
      assert(!webBridgeSrc.includes('switchToMobileUi') && !webBridgeSrc.includes('ui=mobile'), 'webBridge.js must have NO switchToMobileUi helper');
      assert(!i18nSrc.includes('webSwitchToMobile'), 'i18n.js must have NO webSwitchToMobile key');

      const manifestRes = await httpRequest(mobilePortA, 'GET', '/manifest.json');
      assert.strictEqual(manifestRes.status, 200);
      assert.strictEqual(manifestRes.data.start_url, '/desktop/');
    });

    // -------------------------------------------------------------------------
    // 20. Isolated connectManualPeer & _probeDirectEndpoint emit ZERO UDP packets
    // -------------------------------------------------------------------------
    await runStep('20. Isolated connectManualPeer emits ZERO UDP discovery packets to port 41234', async () => {
      const isoVaultA = createTempVault('isoUdpA');
      const isoVaultB = createTempVault('isoUdpB');
      const isoDbA = new TwinSyncDatabase(path.join(isoVaultA.metaDir, 'twinsync.db'));
      const isoDbB = new TwinSyncDatabase(path.join(isoVaultB.metaDir, 'twinsync.db'));
      let isoMeshA = null;
      let isoMeshB = null;
      let spySock = null;

      try {
        const isoIdA = isoDbA.completeOnboarding({
          displayName: 'Isolated-TCP-A',
          securityQuestion: 'Q1',
          securityAnswer: 'A1',
        });
        const isoIdB = isoDbB.completeOnboarding({
          displayName: 'Isolated-TCP-B',
          securityQuestion: 'Q2',
          securityAnswer: 'A2',
        });

        spySock = dgram.createSocket('udp4');
        const spyMessages = [];
        spySock.on('message', (msg, rinfo) => {
          spyMessages.push({ msg: msg.toString('utf8'), rinfo });
        });
        const spyPort = await new Promise((resolve, reject) => {
          spySock.once('error', reject);
          spySock.bind(0, '127.0.0.1', () => resolve(spySock.address().port));
        });

        isoMeshA = new MeshNetwork({
          db: isoDbA,
          vaultPaths: isoVaultA,
          udpPort: 0,
          wsPort: 0,
          broadcastAddresses: [],
          enableTailscaleDiscovery: false,
          discoveryIntervalMs: 500,
        });
        isoMeshB = new MeshNetwork({
          db: isoDbB,
          vaultPaths: isoVaultB,
          udpPort: 0,
          wsPort: 0,
          broadcastAddresses: [],
          enableTailscaleDiscovery: false,
          discoveryIntervalMs: 500,
        });

        await isoMeshA.start();
        await isoMeshB.start();

        const udpSendCalls = [];
        const origUdpSend = isoMeshA.udpSocket.send.bind(isoMeshA.udpSocket);
        isoMeshA.udpSocket.send = (...args) => {
          udpSendCalls.push({ port: args[1], host: args[2] });
          return origUdpSend(...args);
        };

        // Direct probe targeting spyPort must NOT emit UDP when isolated
        const probed = isoMeshA._probeDirectEndpoint('127.0.0.1', isoMeshB.wsPort, {
          force: true,
          udpPort: spyPort,
        });
        assert.strictEqual(probed, true);

        await waitFor(
          () =>
            isoDbA.getPeer(isoIdB.uuid)?.status === 'online' &&
            isoDbB.getPeer(isoIdA.uuid)?.status === 'online',
          { desc: 'Isolated meshes connected via TCP/WS without UDP' }
        );

        // Also call connectManualPeer (defaults to udpPort 41234) and verify 0 UDP packets sent
        const manualRes = await isoMeshA.connectManualPeer(`127.0.0.1:${isoMeshB.wsPort}`);
        assert.strictEqual(manualRes.ok, true);
        assert.strictEqual(manualRes.connected, true);

        await sleep(150);
        assert.strictEqual(
          udpSendCalls.length,
          0,
          `Isolated mesh must not send UDP packets (saw: ${JSON.stringify(udpSendCalls)})`
        );
        assert.strictEqual(spyMessages.length, 0, 'UDP spy socket must receive 0 packets');
      } finally {
        try { if (spySock) spySock.close(); } catch (_) {}
        try { if (isoMeshA) await isoMeshA.stop(); } catch (_) {}
        try { if (isoMeshB) await isoMeshB.stop(); } catch (_) {}
        try { isoDbA.close(); } catch (_) {}
        try { isoDbB.close(); } catch (_) {}
        try { fs.rmSync(isoVaultA.vaultRoot, { recursive: true, force: true }); } catch (_) {}
        try { fs.rmSync(isoVaultB.vaultRoot, { recursive: true, force: true }); } catch (_) {}
      }
    });

    // -------------------------------------------------------------------------
    // 21. Full Desktop Web Portal Parity & Offline Installer Routes
    // -------------------------------------------------------------------------
    await runStep('21. Desktop Web Portal Parity, Smart Routing & Offline Installer Routes', async () => {
      const distIndexPath = path.join(__dirname, '..', 'dist-renderer', 'index.html');
      const hasBuiltRenderer = fs.existsSync(distIndexPath);

      // Always-Desktop Routing assertions (for Desktop & Mobile User-Agents)
      if (hasBuiltRenderer) {
        const deskUaRes = await httpRequest(mobilePortA, 'GET', '/?mode=portal', {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        });
        assert.strictEqual(deskUaRes.status, 302);
        assert.strictEqual(deskUaRes.headers.location, '/desktop/?mode=portal');

        const uiMobRes = await httpRequest(mobilePortA, 'GET', '/?mode=portal&ui=mobile', {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        });
        assert.strictEqual(uiMobRes.status, 302);
        assert.strictEqual(uiMobRes.headers.location, '/desktop/?mode=portal');

        const mobUaRes = await httpRequest(mobilePortA, 'GET', '/?mode=portal', {
          headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile' },
        });
        assert.strictEqual(mobUaRes.status, 302);
        assert.strictEqual(mobUaRes.headers.location, '/desktop/?mode=portal');

        const deskNoSlash = await httpRequest(mobilePortA, 'GET', '/desktop?mode=portal');
        assert.strictEqual(deskNoSlash.status, 302);
        assert.strictEqual(deskNoSlash.headers.location, '/desktop/?mode=portal');

        const deskStatic = await httpRequest(mobilePortA, 'GET', '/desktop/?mode=portal');
        assert.strictEqual(deskStatic.status, 200);
        assert(deskStatic.raw.includes('TwinSync Pro'));
      }

      // Offline Installer Info & Download streaming with cleanup
      const fixtureInstallerSrc = path.join(tempWorkDir, 'TwinSync-Pro-Setup-Fixture.exe');
      const fixturePayload = Buffer.from('MZ_TWINSYNC_PRO_OFFLINE_INSTALLER_FIXTURE_BYTES');
      fs.writeFileSync(fixtureInstallerSrc, fixturePayload);

      try {
        const imported = importInstallerFile(fixtureInstallerSrc, vaultA, '2.0.0');
        assert.strictEqual(imported.available, true);

        const instInfoRes = await httpRequest(mobilePortA, 'GET', '/api/installer/info');
        assert.strictEqual(instInfoRes.status, 200);
        assert.strictEqual(instInfoRes.data.ok, true);
        assert.strictEqual(instInfoRes.data.available, true);
        assert.strictEqual(instInfoRes.data.fileName, 'TwinSync-Pro-Setup-Fixture.exe');
        assert.strictEqual(instInfoRes.data.size, fixturePayload.length);

        const instDlRes = await httpRequest(mobilePortA, 'GET', '/api/installer/download');
        assert.strictEqual(instDlRes.status, 200);
        assert.strictEqual(instDlRes.headers['content-type'], 'application/octet-stream');
        assert(
          String(instDlRes.headers['content-disposition'] || '').includes('TwinSync-Pro-Setup-Fixture.exe'),
          'Download header must include fixture filename'
        );
        assert(instDlRes.rawBuf.equals(fixturePayload), 'Downloaded installer bytes must match fixture');
      } finally {
        try { fs.rmSync(fixtureInstallerSrc, { force: true }); } catch (_) {}
        try {
          if (fs.existsSync(vaultA.installersDir)) {
            for (const f of fs.readdirSync(vaultA.installersDir)) {
              fs.rmSync(path.join(vaultA.installersDir, f), { recursive: true, force: true });
            }
          }
        } catch (_) {}
      }

      // Desktop Web Parity Authenticated REST APIs
      const tokA = mobileA.sessionToken;
      const peersRes = await httpRequest(mobilePortA, 'GET', '/api/peers', { token: tokA });
      assert.strictEqual(peersRes.status, 200);
      assert.strictEqual(peersRes.data.ok, true);
      assert(Array.isArray(peersRes.data.peers));

      const dmRes = await httpRequest(mobilePortA, 'POST', '/api/conversations/dm', {
        token: tokA,
        body: { peerUuid: idB.uuid },
      });
      assert.strictEqual(dmRes.status, 200);
      const parityConvId = dmRes.data.conversation.id;

      const mkFolder = await httpRequest(mobilePortA, 'POST', '/api/vault/folder', {
        token: tokA,
        body: { parentPath: '', name: 'PortalParity' },
      });
      assert.strictEqual(mkFolder.status, 200);

      const renameRes = await httpRequest(mobilePortA, 'POST', '/api/vault/rename', {
        token: tokA,
        body: { relPath: 'PortalParity', newName: 'PortalRenamed' },
      });
      assert.strictEqual(renameRes.status, 200);
      assert.strictEqual(renameRes.data.node.rel_path, 'PortalRenamed');

      const propsRes = await httpRequest(mobilePortA, 'GET', '/api/vault/properties?path=PortalRenamed', {
        token: tokA,
      });
      assert.strictEqual(propsRes.status, 200);
      assert.strictEqual(propsRes.data.node.rel_path, 'PortalRenamed');

      const permRes = await httpRequest(mobilePortA, 'PUT', '/api/vault/permissions', {
        token: tokA,
        body: { relPath: 'PortalRenamed', permMode: 'private', password: 'initial-pw' },
      });
      assert.strictEqual(permRes.status, 200);
      assert.strictEqual(permRes.data.node.perm_mode, 'private');

      const recInfoRes = await httpRequest(mobilePortA, 'GET', '/api/vault/recovery-info?path=PortalRenamed', {
        token: tokA,
      });
      assert.strictEqual(recInfoRes.status, 200);
      assert.strictEqual(recInfoRes.data.securityQuestion, 'First pet?');

      const recPwRes = await httpRequest(mobilePortA, 'POST', '/api/vault/recover-password', {
        token: tokA,
        body: {
          relPath: 'PortalRenamed',
          method: 'security_qa',
          answerOrKey: 'Fluffy',
          newPassword: 'updated-pw',
        },
      });
      assert.strictEqual(recPwRes.status, 200);
      assert.strictEqual(recPwRes.data.ok, true);

      const chkShareRes = await httpRequest(mobilePortA, 'GET', '/api/chat/check-vault-share?path=PortalRenamed', {
        token: tokA,
      });
      assert.strictEqual(chkShareRes.status, 200);
      assert.strictEqual(chkShareRes.data.isProtected, true);

      const shareRes = await httpRequest(mobilePortA, 'POST', '/api/chat/share-vault', {
        token: tokA,
        body: {
          relPath: 'PortalRenamed',
          conversationId: parityConvId,
          mode: 'deeplink',
          caption: 'Shared via REST parity',
        },
      });
      assert.strictEqual(shareRes.status, 200);
      assert.strictEqual(shareRes.data.message.type, 'vault_link');
      assert.strictEqual(shareRes.data.message.vault_link_path, 'PortalRenamed');

      const moveCopyRes = await httpRequest(mobilePortA, 'POST', '/api/vault/move-or-copy', {
        token: tokA,
        body: {
          op: 'copy',
          sourcePaths: ['PortalRenamed'],
          targetParentPath: '',
          conflictStrategy: 'keep_both',
        },
      });
      assert.strictEqual(moveCopyRes.status, 200);
      assert.strictEqual(moveCopyRes.data.ok, true);

      const delRes = await httpRequest(mobilePortA, 'POST', '/api/vault/delete', {
        token: tokA,
        body: { relPath: 'PortalRenamed' },
      });
      assert.strictEqual(delRes.status, 200);
      const deletedTrashId = delRes.data.trashItem.id;

      const trashList1 = await httpRequest(mobilePortA, 'GET', '/api/trash', { token: tokA });
      assert.strictEqual(trashList1.status, 200);
      assert(trashList1.data.items.some((i) => i.id === deletedTrashId));

      const restoreRes = await httpRequest(mobilePortA, 'POST', '/api/trash/restore', {
        token: tokA,
        body: { trashId: deletedTrashId },
      });
      assert.strictEqual(restoreRes.status, 200);
      assert.strictEqual(restoreRes.data.ok, true);

      const delAgain = await httpRequest(mobilePortA, 'POST', '/api/vault/delete', {
        token: tokA,
        body: { relPath: 'PortalRenamed' },
      });
      assert.strictEqual(delAgain.status, 200);
      const purgeTrashId = delAgain.data.trashItem.id;

      const purgeRes = await httpRequest(mobilePortA, 'DELETE', `/api/trash/${encodeURIComponent(purgeTrashId)}`, {
        token: tokA,
      });
      assert.strictEqual(purgeRes.status, 200);
      assert.strictEqual(purgeRes.data.ok, true);

      const trashList2 = await httpRequest(mobilePortA, 'GET', '/api/trash', { token: tokA });
      assert.strictEqual(trashList2.status, 200);
      assert(!trashList2.data.items.some((i) => i.id === purgeTrashId));
    });

    // -------------------------------------------------------------------------
    // 22. networkHealth.js & Static Integrity Assertions (Portal, Filters, Zero Footprint)
    // -------------------------------------------------------------------------
    await runStep('22. networkHealth.js Checks & Static UI/Zero-Footprint Integrity Assertions', async () => {
      assert.strictEqual(
        formatRuleList(['Rule One', { name: 'Rule Two' }]),
        'Rule One, Rule Two'
      );

      const health = await checkWindowsNetworkHealth({ exePath: process.execPath });
      assert.strictEqual(health.ok, true);
      assert.strictEqual(typeof health.supported, 'boolean');
      assert(Array.isArray(health.publicProfiles));
      assert(Array.isArray(health.missingFirewallRules));
      if (process.platform !== 'win32') {
        assert.strictEqual(health.supported, false);
        assert.strictEqual(health.needsAction, false);
      }

      const emptyVault = createTempVault('nhEmpty');
      try {
        const probe = findCachedInstaller(emptyVault, '2.0.0');
        assert.strictEqual(typeof probe.available, 'boolean');
        const unitExe = path.join(emptyVault.vaultRoot, 'TwinSync-Pro-Setup-Unit.exe');
        fs.writeFileSync(unitExe, 'MZ_UNIT_TEST_PAYLOAD');
        const importedUnit = importInstallerFile(unitExe, emptyVault, '2.0.0');
        assert.strictEqual(importedUnit.available, true);
        assert.strictEqual(importedUnit.fileName, 'TwinSync-Pro-Setup-Unit.exe');
      } finally {
        fs.rmSync(emptyVault.vaultRoot, { recursive: true, force: true });
      }

      const fileManagerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'FileManager.jsx'), 'utf8');
      assert(
        /import\s*\{[^}]*\bcreatePortal\b[^}]*\}\s*from\s*['"]react-dom['"]/.test(fileManagerSrc),
        'FileManager.jsx must import createPortal from react-dom'
      );
      assert(
        fileManagerSrc.includes('createPortal(') && fileManagerSrc.includes('zIndex: 9999'),
        'FileManager.jsx PresenceBadge must render tooltip via createPortal with fixed zIndex 9999'
      );

      const chatWorkspaceSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'ChatWorkspace.jsx'), 'utf8');
      assert(
        /onlineQuickPeers[\s\S]*p\.status\s*===\s*['"]online['"]/.test(chatWorkspaceSrc),
        'ChatWorkspace.jsx must filter quick-start peers strip to online peers only'
      );

      const webBridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'webBridge.js'), 'utf8');
      const webAuthSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'WebPortalAuth.jsx'), 'utf8');
      const i18nSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'i18n.js'), 'utf8');

      for (const [label, content] of [
        ['src/renderer/webBridge.js', webBridgeSrc],
        ['src/renderer/components/WebPortalAuth.jsx', webAuthSrc],
      ]) {
        assert(
          !/\b(localStorage|sessionStorage)\b|document\.cookie/.test(content),
          `${label} must have ZERO localStorage/sessionStorage/cookie usage`
        );
      }

      assert(
        webAuthSrc.includes('webSelectAccountHint') &&
          (i18nSrc.match(/webSelectAccountHint\s*:/g) || []).length >= 2,
        'WebPortalAuth.jsx and both AR/EN dicts in i18n.js must define webSelectAccountHint'
      );
    });

    // -------------------------------------------------------------------------
    // 23. Adapter Ranking, Per-Adapter QR, Preferences Persistence & Windows Registry FW Parser
    // -------------------------------------------------------------------------
    await runStep('23. Adapter Classification, Per-Adapter QRs, Preferences & Win32 Registry FW Parser', async () => {
      // 1. Adapter classification & ranking priority
      const clsEth = classifyAdapter('Ethernet', '192.168.1.50');
      const clsWifi = classifyAdapter('Wi-Fi', '192.168.1.21');
      const clsTs = classifyAdapter('Tailscale', '100.98.94.55');
      const clsVm1 = classifyAdapter('VMware Network Adapter VMnet1', '192.168.211.1');
      const clsVm8 = classifyAdapter('VMware Network Adapter VMnet8', '192.168.28.1');

      assert.strictEqual(clsEth.category, 'ethernet');
      assert.strictEqual(clsEth.isVirtual, false);
      assert.strictEqual(clsWifi.category, 'wifi');
      assert.strictEqual(clsWifi.isVirtual, false);
      assert.strictEqual(clsTs.category, 'vpn');
      assert.strictEqual(clsTs.isVirtual, false);
      assert.strictEqual(clsVm1.category, 'virtual');
      assert.strictEqual(clsVm1.isVirtual, true);
      assert.strictEqual(clsVm8.category, 'virtual');
      assert.strictEqual(clsVm8.isVirtual, true);
      assert(clsEth.priority > clsTs.priority && clsWifi.priority > clsTs.priority);
      assert(clsTs.priority > clsVm1.priority && clsTs.priority > clsVm8.priority);

      // 2. Real getPairingInfo() per-adapter QRs & preferences persistence in dbA
      const initialPairing = await mobileA.getPairingInfo();
      assert.strictEqual(initialPairing.ok, true);
      assert.strictEqual(initialPairing.preferences.hideVirtualAdapters, true);
      assert(Array.isArray(initialPairing.allAdapters));
      assert(initialPairing.quickLink.adapters.length >= 1);
      assert(initialPairing.portal.adapters.length >= 1);

      for (const item of initialPairing.quickLink.adapters) {
        assert(item.qrDataUrl.startsWith('data:image/png;base64,'), 'QuickLink adapter must have qrDataUrl');
        assert.strictEqual(typeof item.category, 'string');
        assert.strictEqual(typeof item.isVirtual, 'boolean');
        assert.strictEqual(typeof item.isPrimary, 'boolean');
      }
      for (const item of initialPairing.portal.adapters) {
        assert(item.qrDataUrl.startsWith('data:image/png;base64,'), 'Portal adapter must have qrDataUrl');
        assert(!item.url.includes('token='), 'Portal adapter URL must omit token');
      }

      const savedPrefs = mobileA.setAdapterPreferences({
        hideVirtualAdapters: false,
        hiddenAdapters: ['test-hide'],
        preferredAdapter: 'test-pref',
      });
      assert.strictEqual(savedPrefs.hideVirtualAdapters, false);
      assert.deepStrictEqual(savedPrefs.hiddenAdapters, ['test-hide']);
      assert.strictEqual(savedPrefs.preferredAdapter, 'test-pref');

      const dbStored = dbA.getSetting('adapter_preferences', null);
      assert.deepStrictEqual(dbStored, {
        hideVirtualAdapters: false,
        hiddenAdapters: ['test-hide'],
        preferredAdapter: 'test-pref',
      });

      const updatedPairing = await mobileA.getPairingInfo();
      assert.deepStrictEqual(updatedPairing.preferences, dbStored);

      // 3. Multi-adapter ranking, virtual hiding & preferredAdapter pinning via mocked networkInterfaces
      const origNetIfaces = os.networkInterfaces;
      try {
        os.networkInterfaces = () => ({
          'VMware Network Adapter VMnet1': [
            { family: 'IPv4', internal: false, address: '192.168.211.1' },
          ],
          'VMware Network Adapter VMnet8': [
            { family: 'IPv4', internal: false, address: '192.168.28.1' },
          ],
          Tailscale: [
            { family: 'IPv4', internal: false, address: '100.98.94.55' },
          ],
          'Wi-Fi': [
            { family: 'IPv4', internal: false, address: '192.168.1.21' },
          ],
          Ethernet: [
            { family: 'IPv4', internal: false, address: '192.168.1.50' },
          ],
        });

        mobileA.setAdapterPreferences({
          hideVirtualAdapters: true,
          hiddenAdapters: [],
          preferredAdapter: '',
        });
        const rankedPairing = await mobileA.getPairingInfo();
        const visibleNames = rankedPairing.quickLink.adapters.map((a) => a.name);
        assert.deepStrictEqual(visibleNames, ['Ethernet', 'Wi-Fi', 'Tailscale']);
        assert(rankedPairing.primaryUrl.includes('192.168.1.50'));
        assert(rankedPairing.portal.primaryUrl.includes('192.168.1.50'));
        assert.strictEqual(rankedPairing.allAdapters.length, 5);
        assert.strictEqual(
          rankedPairing.allAdapters.find((a) => a.name === 'VMware Network Adapter VMnet1').visible,
          false
        );

        // Pin Wi-Fi as default primary adapter and unhide virtual adapters
        mobileA.setAdapterPreferences({
          hideVirtualAdapters: false,
          hiddenAdapters: ['Tailscale'],
          preferredAdapter: 'Wi-Fi',
        });
        const pinnedPairing = await mobileA.getPairingInfo();
        const pinnedNames = pinnedPairing.quickLink.adapters.map((a) => a.name);
        assert.strictEqual(pinnedNames[0], 'Wi-Fi');
        assert(pinnedPairing.primaryUrl.includes('192.168.1.21'));
        assert(pinnedPairing.portal.primaryUrl.includes('192.168.1.21'));
        assert(pinnedNames.includes('VMware Network Adapter VMnet1'));
        assert(!pinnedNames.includes('Tailscale'));
        assert.strictEqual(pinnedPairing.quickLink.adapters[0].isPrimary, true);
        assert(pinnedPairing.quickLink.adapters.every((a) => a.qrDataUrl.startsWith('data:image/png;base64,')));
        assert(pinnedPairing.portal.adapters.every((a) => a.qrDataUrl.startsWith('data:image/png;base64,')));
      } finally {
        os.networkInterfaces = origNetIfaces;
        mobileA.setAdapterPreferences({
          hideVirtualAdapters: true,
          hiddenAdapters: [],
          preferredAdapter: '',
        });
      }

      // 4. networkHealth.js virtual adapter detection & Windows Registry firewall parser
      assert.strictEqual(isVirtualAdapterName('VMware Network Adapter VMnet1'), true);
      assert.strictEqual(isVirtualAdapterName('vEthernet (WSL)'), true);
      assert.strictEqual(isVirtualAdapterName('docker0'), true);
      assert.strictEqual(isVirtualAdapterName('Wi-Fi'), false);
      assert.strictEqual(isVirtualAdapterName('Ethernet'), false);

      const expectedRules = [
        'TwinSync Pro LAN',
        'TwinSync Pro Mesh TCP 41235',
        'TwinSync Pro Portal TCP 41236',
        'TwinSync Pro Discovery UDP 41234',
      ];
      const regSamples = [
        'v2.31|Action=Allow|Active=TRUE|Dir=In|App=C:\\Program Files\\TwinSync Pro\\TwinSync Pro.exe|Name=TwinSync Pro LAN|',
        'v2.31|Action=Allow|Active=TRUE|Dir=In|Protocol=6|LPort=41235|Name=TwinSync Pro Mesh TCP 41235|',
        'v2.31|Action=Allow|Active=FALSE|Dir=In|Protocol=6|LPort=41236|Name=TwinSync Pro Portal TCP 41236|',
        'v2.31|Action=Block|Active=TRUE|Dir=In|Protocol=17|LPort=41234|Name=TwinSync Pro Discovery UDP 41234|',
        'v2.31|Action=Allow|Active=TRUE|Dir=Out|Protocol=17|LPort=41234|Name=TwinSync Pro Discovery UDP 41234|',
      ];
      const matchedSet = parseRegistryFirewallRules(regSamples, expectedRules);
      assert.strictEqual(matchedSet.has('TwinSync Pro LAN'), true);
      assert.strictEqual(matchedSet.has('TwinSync Pro Mesh TCP 41235'), true);
      assert.strictEqual(matchedSet.has('TwinSync Pro Portal TCP 41236'), false, 'Inactive rule must NOT match');
      assert.strictEqual(matchedSet.has('TwinSync Pro Discovery UDP 41234'), false, 'Block or Dir=Out must NOT match');
    });

    // -------------------------------------------------------------------------
    // 24. Per-User Chat Actions (Pin, Archive, Unread, Clear, Delete, REST + 403, No Mute)
    // -------------------------------------------------------------------------
    await runStep('24. Per-User Chat Actions (Pin, Archive, Unread, Clear, Delete, REST & No Mute)', async () => {
      const peerC = dbA.createStandalonePeer({
        name: 'Charlie Mobile',
        pinHash: 'stubhashC',
        securityQuestion: 'City?',
        securityAnswerHash: 'stubansC',
        recoveryCodeHash: 'stubreccC',
        gatewayUuid: idA.uuid,
      });
      const peerD = dbA.createStandalonePeer({
        name: 'Dana Mobile',
        pinHash: 'stubhashD',
        securityQuestion: 'Color?',
        securityAnswerHash: 'stubansD',
        recoveryCodeHash: 'stubreccD',
        gatewayUuid: idA.uuid,
      });

      const dmAC = dbA.ensureDmConversation(idA.uuid, peerC.uuid);
      const dmAD = dbA.ensureDmConversation(idA.uuid, peerD.uuid);
      const grpACD = dbA.createGroup({
        name: 'Test 24 Group',
        memberUuids: [idA.uuid, peerC.uuid, peerD.uuid],
        creatorUuid: idA.uuid,
      });

      // Ensure predictable updated_at ordering before pinning
      const baseTs = Date.now() + 10000;
      dbA.saveMessage({
        id: crypto.randomUUID(),
        conversation_id: dmAC.id,
        sender_uuid: peerC.uuid,
        sender_name: peerC.display_name,
        body: 'Msg from Charlie',
        created_at: baseTs + 100,
      });
      dbA.saveMessage({
        id: crypto.randomUUID(),
        conversation_id: dmAD.id,
        sender_uuid: peerD.uuid,
        sender_name: peerD.display_name,
        body: 'Msg from Dana',
        created_at: baseTs + 200,
      });
      dbA.saveMessage({
        id: crypto.randomUUID(),
        conversation_id: grpACD.id,
        sender_uuid: idA.uuid,
        sender_name: 'Alice',
        body: 'Msg in group',
        created_at: baseTs + 300,
      });

      // 1. Pin/Unpin sorting (most recently pinned first, pinned above unpinned)
      dbA.setConversationPinned(dmAC.id, idA.uuid, true);
      await sleep(15);
      dbA.setConversationPinned(dmAD.id, idA.uuid, true);

      let listA = dbA.getConversations(idA.uuid);
      const idxAD = listA.findIndex((c) => c.id === dmAD.id);
      const idxAC = listA.findIndex((c) => c.id === dmAC.id);
      const idxGrp = listA.findIndex((c) => c.id === grpACD.id);
      assert.strictEqual(idxAD, 0, 'Most recently pinned chat must appear first');
      assert.strictEqual(idxAC, 1, 'Earlier pinned chat must appear second');
      assert(idxGrp > idxAC, 'Unpinned chat must appear below pinned chats');
      assert.strictEqual(listA[idxAD].isPinned, true);
      assert.strictEqual(listA[idxAC].isPinned, true);
      assert.strictEqual(listA[idxGrp].isPinned, false);

      // 2. Archive/Unarchive: archiving unpins; pinning unarchives; archived flag exposed
      const archRes = dbA.setConversationArchived(dmAD.id, idA.uuid, true);
      assert.strictEqual(archRes.isArchived, true);
      assert.strictEqual(archRes.isPinned, false, 'Archiving must unpin the conversation');
      assert.strictEqual(archRes.pinnedAt, 0);

      listA = dbA.getConversations(idA.uuid);
      const dmADArchived = listA.find((c) => c.id === dmAD.id);
      assert.strictEqual(dmADArchived.isArchived, true);
      assert.strictEqual(dmADArchived.isPinned, false);

      const repinRes = dbA.setConversationPinned(dmAD.id, idA.uuid, true);
      assert.strictEqual(repinRes.isPinned, true);
      assert.strictEqual(repinRes.isArchived, false, 'Pinning must unarchive the conversation');

      // Cleanup pin state
      dbA.setConversationPinned(dmAC.id, idA.uuid, false);
      dbA.setConversationPinned(dmAD.id, idA.uuid, false);

      // 3. Mark Unread/Read (manualUnread flag cleared automatically on markConversationRead)
      dbA.setConversationManualUnread(dmAC.id, idA.uuid, true);
      let convAC = dbA.getConversations(idA.uuid).find((c) => c.id === dmAC.id);
      assert.strictEqual(convAC.manualUnread, true);

      dbA.markConversationRead(dmAC.id, idA.uuid);
      convAC = dbA.getConversations(idA.uuid).find((c) => c.id === dmAC.id);
      assert.strictEqual(convAC.manualUnread, false, 'markConversationRead must clear manualUnread');

      // 4. Clear Messages (hides older messages for that user ONLY while preserving peer's messages)
      const clearState = dbA.clearConversationForUser(dmAC.id, idA.uuid);
      assert(clearState.clearedBeforeTs > 0, 'clearedBeforeTs must be recorded');

      const msgsForA = dbA.getMessages(dmAC.id, { actorUuid: idA.uuid });
      assert.strictEqual(msgsForA.length, 0, 'Cleared chat must hide older messages for actor');
      convAC = dbA.getConversations(idA.uuid).find((c) => c.id === dmAC.id);
      assert.strictEqual(convAC.lastMessage, null, 'lastMessage must be null after clear for actor');

      const msgsForCharlie = dbA.getMessages(dmAC.id, { actorUuid: peerC.uuid });
      assert(msgsForCharlie.length >= 1, 'Peer messages must remain untouched after actor clears');
      const convACForCharlie = dbA.getConversations(peerC.uuid).find((c) => c.id === dmAC.id);
      assert(convACForCharlie && convACForCharlie.lastMessage, 'Peer lastMessage must remain intact');

      // 5. Delete Chat (hides chat & older messages, stays hidden on <= cleared_before_ts, resurrects on > cleared_before_ts or ensureDmConversation)
      const delState = dbA.deleteConversationForUser(dmAC.id, idA.uuid);
      assert.strictEqual(delState.isDeleted, true);
      assert.strictEqual(
        dbA.getConversations(idA.uuid).some((c) => c.id === dmAC.id),
        false,
        'Deleted chat must be hidden for actor'
      );
      assert.strictEqual(
        dbA.getConversations(peerC.uuid).some((c) => c.id === dmAC.id),
        true,
        'Deleted chat must remain visible for peer'
      );

      // Older delta-synced messages (created_at <= cleared_before_ts) must NOT resurrect deleted chat
      dbA.saveMessage({
        id: crypto.randomUUID(),
        conversation_id: dmAC.id,
        sender_uuid: peerC.uuid,
        sender_name: peerC.display_name,
        body: 'Old delta sync before cutoff',
        created_at: delState.clearedBeforeTs - 500,
      });
      dbA.saveMessage({
        id: crypto.randomUUID(),
        conversation_id: dmAC.id,
        sender_uuid: peerC.uuid,
        sender_name: peerC.display_name,
        body: 'Old delta sync exact boundary',
        created_at: delState.clearedBeforeTs,
      });
      assert.strictEqual(
        dbA.getConversations(idA.uuid).some((c) => c.id === dmAC.id),
        false,
        'Older delta-synced messages must NOT resurrect deleted chat'
      );

      // Genuinely new message (created_at > cleared_before_ts) MUST resurrect chat
      dbA.saveMessage({
        id: crypto.randomUUID(),
        conversation_id: dmAC.id,
        sender_uuid: peerC.uuid,
        sender_name: peerC.display_name,
        body: 'Fresh message after delete',
        created_at: delState.clearedBeforeTs + 5000,
      });
      const resurrectedList = dbA.getConversations(idA.uuid);
      const resurrectedConv = resurrectedList.find((c) => c.id === dmAC.id);
      assert(resurrectedConv, 'Genuinely new message must resurrect deleted chat');
      assert.strictEqual(resurrectedConv.lastMessage.body, 'Fresh message after delete');
      const visibleAfterResurrect = dbA.getMessages(dmAC.id, { actorUuid: idA.uuid });
      assert.strictEqual(visibleAfterResurrect.length, 1);
      assert.strictEqual(visibleAfterResurrect[0].body, 'Fresh message after delete');

      // Deleting again and calling ensureDmConversation must also resurrect
      dbA.deleteConversationForUser(dmAC.id, idA.uuid);
      assert.strictEqual(dbA.getConversations(idA.uuid).some((c) => c.id === dmAC.id), false);
      dbA.ensureDmConversation(idA.uuid, peerC.uuid);
      assert.strictEqual(
        dbA.getConversations(idA.uuid).some((c) => c.id === dmAC.id),
        true,
        'ensureDmConversation must resurrect deleted DM for actor'
      );

      // 6. MobileServer REST endpoints + 403 FORBIDDEN guard for non-members
      const tokA = mobileA.sessionToken;
      const pinHttp = await httpRequest(
        mobilePortA,
        'POST',
        `/api/conversations/${encodeURIComponent(dmAD.id)}/pin`,
        { token: tokA, body: { isPinned: true } }
      );
      assert.strictEqual(pinHttp.status, 200);
      assert.strictEqual(pinHttp.data.state.isPinned, true);

      const archHttp = await httpRequest(
        mobilePortA,
        'POST',
        `/api/conversations/${encodeURIComponent(dmAD.id)}/archive`,
        { token: tokA, body: { isArchived: true } }
      );
      assert.strictEqual(archHttp.status, 200);
      assert.strictEqual(archHttp.data.state.isArchived, true);
      assert.strictEqual(archHttp.data.state.isPinned, false);

      const unarchHttp = await httpRequest(
        mobilePortA,
        'POST',
        `/api/conversations/${encodeURIComponent(dmAD.id)}/archive`,
        { token: tokA, body: { isArchived: false } }
      );
      assert.strictEqual(unarchHttp.status, 200);
      assert.strictEqual(unarchHttp.data.state.isArchived, false);

      const unreadHttp = await httpRequest(
        mobilePortA,
        'POST',
        `/api/conversations/${encodeURIComponent(dmAD.id)}/unread`,
        { token: tokA, body: { isUnread: true } }
      );
      assert.strictEqual(unreadHttp.status, 200);
      assert.strictEqual(unreadHttp.data.state.manualUnread, true);

      const readHttp = await httpRequest(
        mobilePortA,
        'POST',
        `/api/conversations/${encodeURIComponent(dmAD.id)}/unread`,
        { token: tokA, body: { isUnread: false } }
      );
      assert.strictEqual(readHttp.status, 200);
      assert.strictEqual(readHttp.data.state.manualUnread, false);

      const clearHttp = await httpRequest(
        mobilePortA,
        'POST',
        `/api/conversations/${encodeURIComponent(dmAD.id)}/clear`,
        { token: tokA, body: {} }
      );
      assert.strictEqual(clearHttp.status, 200);
      assert(clearHttp.data.state.clearedBeforeTs > 0);

      const delHttp = await httpRequest(
        mobilePortA,
        'DELETE',
        `/api/conversations/${encodeURIComponent(dmAD.id)}`,
        { token: tokA }
      );
      assert.strictEqual(delHttp.status, 200);
      assert.strictEqual(delHttp.data.state.isDeleted, true);

      // Register an outsider portal user who is NOT a member of dmAC.id
      const outsiderReg = await httpRequest(mobilePortA, 'POST', '/api/auth/register', {
        body: {
          name: 'Outsider User',
          pin: '2468',
          securityQuestion: 'Pet?',
          securityAnswer: 'Rex',
        },
      });
      assert.strictEqual(outsiderReg.status, 200);
      const outsiderToken = outsiderReg.data.token;

      for (const [method, endpoint, body] of [
        ['POST', `/api/conversations/${encodeURIComponent(dmAC.id)}/pin`, { isPinned: true }],
        ['POST', `/api/conversations/${encodeURIComponent(dmAC.id)}/archive`, { isArchived: true }],
        ['POST', `/api/conversations/${encodeURIComponent(dmAC.id)}/unread`, { isUnread: true }],
        ['POST', `/api/conversations/${encodeURIComponent(dmAC.id)}/clear`, {}],
        ['DELETE', `/api/conversations/${encodeURIComponent(dmAC.id)}`, null],
      ]) {
        const forbiddenRes = await httpRequest(mobilePortA, method, endpoint, {
          token: outsiderToken,
          body,
        });
        assert.strictEqual(forbiddenRes.status, 403, `Expected 403 for non-member on ${method} ${endpoint}`);
        assert.strictEqual(forbiddenRes.data.code, 'FORBIDDEN');
      }

      // 7. Static assertion: ZERO mute chat option in ChatWorkspace.jsx / database.js / mobileServer.js / preload.js / webBridge.js
      const chatWorkspaceSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'ChatWorkspace.jsx'), 'utf8');
      const dbSrc = fs.readFileSync(path.join(__dirname, '..', 'database.js'), 'utf8');
      const mobileSrvSrc = fs.readFileSync(path.join(__dirname, '..', 'mobileServer.js'), 'utf8');
      const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
      const webBridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'webBridge.js'), 'utf8');

      assert(!/\bmute\b/i.test(chatWorkspaceSrc), 'ChatWorkspace.jsx must have NO mute chat option');
      assert(!/\bmute\b/i.test(dbSrc), 'database.js must have NO mute column or method');
      assert(!/\bmute\b/i.test(mobileSrvSrc), 'mobileServer.js must have NO mute route');
      assert(!/\bmute\b/i.test(preloadSrc), 'preload.js must have NO mute IPC');
      assert(!/\bmute\b/i.test(webBridgeSrc), 'webBridge.js must have NO mute method');
    });

    // -------------------------------------------------------------------------
    // 25. Desktop Toolbar Hiding, Multi-Account Switch/Isolation & Developer Credit
    // -------------------------------------------------------------------------
    await runStep('25. Desktop Toolbar Hiding, Multi-Account Isolation & Developer Credit', async () => {
      // 1. Static assertions on main.js toolbar hiding
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
      assert(mainSrc.includes('Menu.setApplicationMenu(null)'), 'main.js must call Menu.setApplicationMenu(null)');
      assert(/autoHideMenuBar\s*:\s*true/.test(mainSrc), 'main.js BrowserWindow must set autoHideMenuBar: true');
      assert(mainSrc.includes('setMenuBarVisibility(false)'), 'main.js must call setMenuBarVisibility(false)');
      assert(mainSrc.includes('removeMenu()'), 'main.js must call removeMenu()');

      // 2. sanitizeIdentityForDesktop master_recovery_key isolation
      const hostRaw = dbA.getIdentity();
      const hostSanitized = sanitizeIdentityForDesktop(hostRaw, { isHostAccount: true, hostUuid: hostRaw.uuid });
      assert.strictEqual(hostSanitized.is_host_account, true);
      assert.strictEqual(hostSanitized.master_recovery_key, hostRaw.master_recovery_key);
      assert.strictEqual(hostSanitized.host_uuid, hostRaw.uuid);

      const nonHostRaw = dbA.createStandalonePeer({
        name: 'Roaming Test User',
        pinHash: 'stubhashR',
        securityQuestion: 'Pet?',
        securityAnswerHash: 'stubansR',
        recoveryCodeHash: 'stubrecR',
        gatewayUuid: hostRaw.uuid,
      });
      const nonHostWithLeakAttempt = { ...nonHostRaw, master_recovery_key: 'LEAK-SHOULD-OMIT' };
      const nonHostSanitized = sanitizeIdentityForDesktop(nonHostWithLeakAttempt, {
        isHostAccount: false,
        hostUuid: hostRaw.uuid,
      });
      assert.strictEqual(nonHostSanitized.is_host_account, false);
      assert.strictEqual(nonHostSanitized.master_recovery_key, '', 'Non-host identity must NEVER expose master_recovery_key');
      assert.strictEqual(nonHostSanitized.host_uuid, hostRaw.uuid);

      // 3. main.js desktop:* IPC handlers & session isolation checks
      for (const ch of [
        'desktop:getAccounts',
        'desktop:login',
        'desktop:register',
        'desktop:activateRegistered',
        'desktop:getRecoveryInfo',
        'desktop:recoverPin',
        'desktop:logout',
      ]) {
        assert(mainSrc.includes(`'${ch}'`), `main.js must register IPC handler ${ch}`);
      }
      assert(mainSrc.includes('unlockedSet.clear()'), 'main.js must clear unlockedSet on account switch/logout');
      assert(mainSrc.includes('sandboxManager.cleanupAll()'), 'main.js must cleanupAll sandbox sessions on switch/logout');

      // 4. sandboxManager._resolveActorDisplayName resolves host and non-host actors
      assert.strictEqual(typeof sandboxA._resolveActorDisplayName, 'function');
      assert.strictEqual(sandboxA._resolveActorDisplayName(hostRaw.uuid), hostRaw.display_name);
      assert.strictEqual(sandboxA._resolveActorDisplayName(nonHostRaw.uuid), 'Roaming Test User');

      // 5. Developer Credit assertions across all Desktop & Web files
      const i18nSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'i18n.js'), 'utf8');
      const settingsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'SettingsView.jsx'), 'utf8');
      const webAuthSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'WebPortalAuth.jsx'), 'utf8');

      assert(
        i18nSrc.includes('مستر أيمن أكرم') && i18nSrc.includes('Mr. Ayman Akram'),
        'i18n.js must include Arabic and English developer credit'
      );
      assert(
        settingsSrc.includes('developedByValue') && settingsSrc.includes('Mr. Ayman Akram'),
        'SettingsView.jsx must render developer credit via developedByValue'
      );
      assert(
        webAuthSrc.includes('developedByValue') && webAuthSrc.includes('Mr. Ayman Akram'),
        'WebPortalAuth.jsx must render developer credit via developedByValue'
      );
    });

    // -------------------------------------------------------------------------
    // 26. Large Upload Streaming, Deep Folder Import & Size, Nested Delete & Multi-Select
    // -------------------------------------------------------------------------
    await runStep('26. Streaming uploads, deep nested folder import/size/delete & multi-select parity', async () => {
      const http = require('http');

      // 1. Deeply nested OS folder import + progress events + recursive subtree stats
      const nestRoot = path.join(tempWorkDir, 'NestedUpload_Root');
      const level2 = path.join(nestRoot, 'Level2');
      const level3 = path.join(level2, 'Level3');
      const emptySub = path.join(nestRoot, 'EmptySub');
      fs.mkdirSync(level3, { recursive: true });
      fs.mkdirSync(emptySub, { recursive: true });
      fs.writeFileSync(path.join(nestRoot, 'root_file.txt'), 'hello-root', 'utf8'); // 10 bytes
      fs.writeFileSync(path.join(level3, 'deep_leaf.bin'), Buffer.alloc(4096, 7)); // 4096 bytes

      const progressEvents = [];
      const onProg = (ev) => progressEvents.push(ev);
      sandboxA.on('vault:upload-progress', onProg);
      const importRes = await sandboxA.importOsPathsToVault(
        [nestRoot],
        '',
        'overwrite',
        idA.uuid,
        unlockedA
      );
      sandboxA.removeListener('vault:upload-progress', onProg);

      assert.strictEqual(importRes.ok, true);
      assert(
        progressEvents.some((e) => e.phase === 'importing') &&
          progressEvents.some((e) => e.phase === 'done'),
        'importOsPathsToVault must emit upload progress and completion events'
      );

      const dirList = meshA.listDirectory('', idA.uuid, unlockedA);
      assert.strictEqual(dirList.ok, true);
      const uploadedFolder = dirList.items.find((n) => n.name === 'NestedUpload_Root');
      assert(uploadedFolder && uploadedFolder.is_dir, 'Uploaded root folder must exist in Vault');
      assert.strictEqual(uploadedFolder.subtreeSize, 4106, 'Folder subtreeSize must equal recursive bytes');
      assert.strictEqual(uploadedFolder.fileCount, 2, 'Folder fileCount must count nested files');
      assert.strictEqual(uploadedFolder.folderCount, 3, 'Folder folderCount must count all nested subfolders');

      const previewFolder = await sandboxA.getFilePreviewData(
        'NestedUpload_Root',
        idA.uuid,
        unlockedA
      );
      assert.strictEqual(previewFolder.kind, 'folder');
      assert.strictEqual(previewFolder.totalSize, 4106);
      assert.strictEqual(previewFolder.fileCount, 2);
      assert.strictEqual(previewFolder.folderCount, 3);

      // 2. Wildcard-safe nested folder deletion + delete-many API
      // Also verify '%' in folder name doesn't escape subtree scope
      const safeFileSrc = path.join(tempWorkDir, 'stay.txt');
      const byeFileSrc = path.join(tempWorkDir, 'inner.txt');
      fs.writeFileSync(safeFileSrc, 'safe', 'utf8');
      fs.writeFileSync(byeFileSrc, 'bye', 'utf8');
      meshA.createFolder('', '100%_KeepSafe', idA.uuid, unlockedA);
      await sandboxA.importOsPathsToVault([safeFileSrc], '100%_KeepSafe', 'overwrite', idA.uuid, unlockedA);
      meshA.createFolder('', '100_WildcardTest', idA.uuid, unlockedA);
      meshA.createFolder('100_WildcardTest', 'SubA', idA.uuid, unlockedA);
      await sandboxA.importOsPathsToVault([byeFileSrc], '100_WildcardTest/SubA', 'overwrite', idA.uuid, unlockedA);

      meshA.deleteToTrash('100_WildcardTest', idA.uuid, unlockedA);
      assert(dbA.getVaultNode('100%_KeepSafe/stay.txt'), 'Wildcard SQL LIKE escaping must preserve 100%_KeepSafe');
      assert(!dbA.getVaultNode('100_WildcardTest/SubA/inner.txt'), 'Nested folder deletion must delete subtree');

      meshA.deleteToTrash('NestedUpload_Root', idA.uuid, unlockedA);
      assert(!dbA.getVaultNode('NestedUpload_Root/Level2/Level3/deep_leaf.bin'), 'Deeply nested folder deleteToTrash must succeed');
      assert(!fs.existsSync(path.join(vaultA.filesDir, 'NestedUpload_Root')), 'Deleted nested folder must be removed from files dir');

      // 3. Streaming raw endpoints (/api/vault/upload-stream & /api/chat/upload-stream) + /api/vault/delete-many + properties subtree stats
      assert.strictEqual(mobileA.server.requestTimeout, 0, 'mobileServer must disable requestTimeout for huge uploads');
      const streamPayload = Buffer.alloc(128 * 1024, 0x41); // 128 KB streamed binary
      const rawPost = (reqPath, headers, buf) =>
        new Promise((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port: mobilePortA,
              path: reqPath,
              method: 'POST',
              headers: {
                Authorization: `Bearer ${mobileA.sessionToken}`,
                'Content-Type': 'application/octet-stream',
                'Content-Length': buf.length,
                ...headers,
              },
            },
            (res) => {
              let raw = '';
              res.setEncoding('utf8');
              res.on('data', (c) => (raw += c));
              res.on('end', () => {
                try {
                  resolve({ status: res.statusCode, data: JSON.parse(raw) });
                } catch (e) {
                  reject(new Error(`Invalid JSON (${res.statusCode}): ${raw}`));
                }
              });
            }
          );
          req.on('error', reject);
          req.write(buf);
          req.end();
        });

      const vStreamRes = await rawPost(
        '/api/vault/upload-stream',
        {
          'X-Target-Parent-Path': '',
          'X-Relative-Dir': encodeURIComponent('StreamFolder/Sub'),
          'X-Conflict-Strategy': 'overwrite',
          'X-File-Name': encodeURIComponent('streamed_installer.exe'),
        },
        streamPayload
      );
      assert.strictEqual(vStreamRes.status, 200);
      assert.strictEqual(vStreamRes.data.ok, true);

      const propRes = await httpRequest(mobilePortA, 'GET', '/api/vault/properties?path=' + encodeURIComponent('StreamFolder'), {
        token: mobileA.sessionToken,
      });
      assert.strictEqual(propRes.status, 200);
      assert.strictEqual(propRes.data.subtreeSize, streamPayload.length);
      assert.strictEqual(propRes.data.fileCount, 1);

      const cStreamRes = await rawPost(
        '/api/chat/upload-stream',
        {
          'X-Conversation-Id': '',
          'X-Send-Message': 'false',
          'X-File-Name': encodeURIComponent('chat_large_stream.bin'),
          'X-File-Mime': 'application/octet-stream',
        },
        streamPayload
      );
      assert.strictEqual(cStreamRes.status, 200);
      assert.strictEqual(cStreamRes.data.attachment.size, streamPayload.length);

      const delManyRes = await httpRequest(mobilePortA, 'POST', '/api/vault/delete-many', {
        token: mobileA.sessionToken,
        body: { relPaths: ['StreamFolder', '100%_KeepSafe'] },
      });
      assert.strictEqual(delManyRes.status, 200);
      assert.strictEqual(delManyRes.data.deleted.length, 2);

      // 4. Desktop & Web Portal parity checks for multi-select, folder upload & progress bar
      const fmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'FileManager.jsx'), 'utf8');
      const webBridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'webBridge.js'), 'utf8');
      assert(fmSrc.includes('collectDroppedWebEntries') && fmSrc.includes('vaultUploadFolder'), 'FileManager.jsx must support folder upload & recursive drag drop');
      assert(fmSrc.includes('activeSelectionPaths') && fmSrc.includes('handleDeleteMany'), 'FileManager.jsx must support multi-select & batch deletion');
      assert(webBridgeSrc.includes('/api/vault/upload-stream') && webBridgeSrc.includes('/api/vault/delete-many'), 'webBridge.js must use streaming upload & batch delete');
    });

    // -------------------------------------------------------------------------
    // 27. Always-Desktop Mobile Routing, Preview Default Closed & UI Bug Fixes
    // -------------------------------------------------------------------------
    await runStep('27. Always-Desktop Mobile Routing, Preview Default Closed & UI Bug Fixes', async () => {
      const mobileAgents = [
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      ];
      for (const ua of mobileAgents) {
        const rootMob = await httpRequest(mobilePortA, 'GET', '/?ui=mobile&mode=linked&token=abc123', {
          headers: { 'User-Agent': ua },
        });
        assert.strictEqual(rootMob.status, 302);
        assert.strictEqual(rootMob.headers.location, '/desktop/?mode=linked&token=abc123');

        const idxMob = await httpRequest(mobilePortA, 'GET', '/index.html?mode=portal&ui=mobile', {
          headers: { 'User-Agent': ua },
        });
        assert.strictEqual(idxMob.status, 302);
        assert.strictEqual(idxMob.headers.location, '/desktop/?mode=portal');
      }

      const deadAppJs = await httpRequest(mobilePortA, 'GET', '/app.js');
      const deadStyles = await httpRequest(mobilePortA, 'GET', '/styles.css');
      assert.strictEqual(deadAppJs.status, 404);
      assert.strictEqual(deadStyles.status, 404);

      const fmSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'FileManager.jsx'), 'utf8');
      const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'App.jsx'), 'utf8');
      const trashSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'components', 'TrashView.jsx'), 'utf8');
      const webBridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'webBridge.js'), 'utf8');

      assert(
        /const\s*\[showPreviewPane,\s*setShowPreviewPane\]\s*=\s*useState\(false\)/.test(fmSrc),
        'FileManager.jsx showPreviewPane must default to false (never auto-open)'
      );
      assert(
        fmSrc.includes('handleTriggerItemPreview') && fmSrc.includes("t('ctxQuickPreview')"),
        'FileManager.jsx must provide explicit quick-preview trigger button on items'
      );
      assert(
        fmSrc.includes('uploadProgress.processedFiles') && fmSrc.includes('uploadProgress.currentName'),
        'FileManager.jsx must read processedFiles and currentName on upload progress'
      );
      assert(
        fmSrc.includes('a.is_dir ? a.subtreeSize : a.size') && fmSrc.includes('vaultPreviewRetry'),
        'FileManager.jsx must sort folders by subtreeSize and offer preview retry on errors'
      );
      assert(
        !/api\.onEvent\(\s*['"]vault:changed['"]/.test(appSrc),
        'App.jsx must not call refreshBootstrap() on every vault:changed event'
      );
      assert(
        trashSrc.includes('parsed?.chainNodes'),
        'TrashView.jsx must detect protected trash items using chainNodes'
      );
      assert(
        webBridgeSrc.includes('clearSession({ sessionExpired: true, resetUrl: true })'),
        'webBridge.js xhrStreamUpload must pass options object to clearSession on 401'
      );
    });

    // -------------------------------------------------------------------------
    // 28. Bulletproof Vault Sync: New Device Hydration, On-Demand Pull, Live CRUD, Tombstones & Unlock Auth
    // -------------------------------------------------------------------------
    await runStep('28. Reliable Vault Sync: New Device Hydration, On-Demand Pull, Live CRUD, Clock-Skew Tombstones & Unlocked Auth', async () => {
      const vaultC = createTempVault('peerC_sync');
      const dbC = new TwinSyncDatabase(path.join(vaultC.metaDir, 'twinsync.db'));
      const openedPathsC = [];
      let meshC = null;
      let sandboxC = null;
      let mobileC = null;
      let mobilePortC = 0;
      const unlockedC = new Set();

      try {
        // 1. Seed 12 files on Peer A BEFORE Peer C exists (nested dirs, Arabic name, binary, protected folder)
        const seedStage = path.join(tempWorkDir, 'SyncSeedStage');
        fs.mkdirSync(path.join(seedStage, 'SyncSeed_Dir', 'SubA'), { recursive: true });
        fs.mkdirSync(path.join(seedStage, 'SyncSeed_Dir', 'SubB'), { recursive: true });
        fs.mkdirSync(path.join(seedStage, 'تقارير'), { recursive: true });
        fs.mkdirSync(path.join(seedStage, 'ClockSkewDir'), { recursive: true });

        const expectedFiles = [];
        for (let i = 1; i <= 7; i++) {
          const p = path.join(seedStage, 'SyncSeed_Dir', 'SubA', `file_${i}.txt`);
          fs.writeFileSync(p, `SEED_FILE_CONTENT_${i}_${'x'.repeat(100)}`, 'utf8');
          expectedFiles.push({ rel: `SyncSeed_Dir/SubA/file_${i}.txt`, src: p });
        }
        const binPath = path.join(seedStage, 'SyncSeed_Dir', 'SubB', 'payload.bin');
        fs.writeFileSync(binPath, crypto.randomBytes(128 * 1024 + 333));
        expectedFiles.push({ rel: 'SyncSeed_Dir/SubB/payload.bin', src: binPath });

        const bin2Path = path.join(seedStage, 'SyncSeed_Dir', 'SubB', 'extra.txt');
        fs.writeFileSync(bin2Path, 'EXTRA_SEED_B', 'utf8');
        expectedFiles.push({ rel: 'SyncSeed_Dir/SubB/extra.txt', src: bin2Path });

        const arSeedPath = path.join(seedStage, 'تقارير', 'تقرير_مالي.txt');
        fs.writeFileSync(arSeedPath, 'بيانات التقرير المالي ٢٠٢٦ - متزامن بنجاح', 'utf8');
        expectedFiles.push({ rel: 'تقارير/تقرير_مالي.txt', src: arSeedPath });

        const skewSeedPath = path.join(seedStage, 'ClockSkewDir', 'skew_child.txt');
        fs.writeFileSync(skewSeedPath, 'WILL_BE_DELETED_WITH_CLOCK_SKEW', 'utf8');
        expectedFiles.push({ rel: 'ClockSkewDir/skew_child.txt', src: skewSeedPath });

        await sandboxA.importOsPathsToVault(
          [
            path.join(seedStage, 'SyncSeed_Dir'),
            path.join(seedStage, 'تقارير'),
            path.join(seedStage, 'ClockSkewDir'),
          ],
          '',
          'overwrite',
          idA.uuid,
          unlockedA
        );

        meshA.createFolder('', 'SecretSyncFolder', idA.uuid, unlockedA);
        meshA.updateFolderPermissions(
          'SecretSyncFolder',
          { permMode: 'private', password: 'sync-secret-42' },
          idA.uuid
        );
        const secretSeed = path.join(seedStage, 'hidden_seed.txt');
        fs.writeFileSync(secretSeed, 'PROTECTED_FOLDER_SEED_FILE', 'utf8');
        await sandboxA.importOsPathsToVault([secretSeed], 'SecretSyncFolder', 'overwrite', idA.uuid, unlockedA);
        expectedFiles.push({ rel: 'SecretSyncFolder/hidden_seed.txt', src: secretSeed });
        assert.strictEqual(expectedFiles.length, 12);

        // Spin up brand-new device C connected ONLY via manual TCP/WS to A
        const idC = dbC.completeOnboarding({
          displayName: 'NewDeviceC',
          securityQuestion: 'Q?',
          securityAnswer: 'A',
        });
        meshC = new MeshNetwork({
          db: dbC,
          vaultPaths: vaultC,
          udpPort: 0,
          wsPort: 0,
          broadcastAddresses: [],
          enableTailscaleDiscovery: false,
          discoveryIntervalMs: 500,
        });
        await meshC.start();
        sandboxC = new SandboxManager({
          db: dbC,
          meshNetwork: meshC,
          vaultPaths: vaultC,
          openPathFn: async (p) => {
            openedPathsC.push(p);
            return '';
          },
        });
        mobileC = new MobileServer({ db: dbC, meshNetwork: meshC, sandboxManager: sandboxC, vaultPaths: vaultC, port: 0 });
        mobilePortC = await mobileC.start();

        await meshC.connectManualPeer(`127.0.0.1:${meshA.wsPort}`);

        await waitFor(
          () =>
            expectedFiles.every(({ rel, src }) => {
              const diskC = path.join(vaultC.filesDir, ...rel.split('/'));
              return fs.existsSync(diskC) && sha256File(diskC) === sha256File(src);
            }),
          { timeoutMs: 12000, desc: 'Brand-new Peer C hydrates all 12 files including binary, Arabic & protected folder' }
        );

        // 2. Simulate metadata-present / disk-missing and verify On-Demand Hydration works everywhere
        const unlinkOnC = (rel) => {
          const p = path.join(vaultC.filesDir, ...rel.split('/'));
          if (fs.existsSync(p)) fs.unlinkSync(p);
          assert.strictEqual(fs.existsSync(p), false);
        };

        unlinkOnC('SyncSeed_Dir/SubA/file_1.txt');
        const openOnDemand = await sandboxC.openVaultFile('SyncSeed_Dir/SubA/file_1.txt', {
          actorUuid: idC.uuid,
          unlockedSet: unlockedC,
        });
        assert.strictEqual(openOnDemand.ok, true, 'openVaultFile must hydrate missing file on demand');
        await sandboxC.closeSession(openOnDemand.sessionId);

        unlinkOnC('تقارير/تقرير_مالي.txt');
        const prevOnDemand = await sandboxC.getFilePreviewData('تقارير/تقرير_مالي.txt', idC.uuid, unlockedC);
        assert.strictEqual(prevOnDemand.ok, true, 'getFilePreviewData must hydrate missing Arabic file on demand');
        assert(prevOnDemand.text.includes('متزامن بنجاح'));

        unlinkOnC('SyncSeed_Dir/SubB/payload.bin');
        const exportOut = path.join(tempWorkDir, 'on_demand_export.bin');
        const saveCopyRes = await sandboxC.saveCopyToDisk('SyncSeed_Dir/SubB/payload.bin', exportOut, idC.uuid, unlockedC);
        assert.strictEqual(saveCopyRes.ok, true, 'saveCopyToDisk must hydrate missing binary file on demand');
        assert.strictEqual(sha256File(exportOut), sha256File(binPath));

        unlinkOnC('SyncSeed_Dir/SubA/file_2.txt');
        const dlRes = await httpRequest(
          mobilePortC,
          'GET',
          '/api/vault/download?path=' + encodeURIComponent('SyncSeed_Dir/SubA/file_2.txt'),
          { token: mobileC.sessionToken }
        );
        assert.strictEqual(dlRes.status, 200, 'HTTP download must hydrate missing file on demand');
        assert.strictEqual(dlRes.rawBuf.toString('utf8'), fs.readFileSync(expectedFiles[1].src, 'utf8'));

        // 3. Instant Live Create -> Edit -> Rename -> Move -> Delete A -> C
        const liveSrc = path.join(tempWorkDir, 'live_instant.txt');
        fs.writeFileSync(liveSrc, 'LIVE_V1', 'utf8');
        await sandboxA.importOsPathsToVault([liveSrc], '', 'overwrite', idA.uuid, unlockedA);
        await waitFor(
          () => {
            const p = path.join(vaultC.filesDir, 'live_instant.txt');
            return fs.existsSync(p) && fs.readFileSync(p, 'utf8') === 'LIVE_V1';
          },
          { desc: 'Peer C receives live uploaded file immediately' }
        );

        fs.writeFileSync(liveSrc, 'LIVE_V2_EDITED_INSTANTLY', 'utf8');
        await sandboxA.importOsPathsToVault([liveSrc], '', 'overwrite', idA.uuid, unlockedA);
        await waitFor(
          () => {
            const p = path.join(vaultC.filesDir, 'live_instant.txt');
            return fs.existsSync(p) && fs.readFileSync(p, 'utf8') === 'LIVE_V2_EDITED_INSTANTLY';
          },
          { desc: 'Peer C receives live edited file immediately' }
        );

        meshA.renameNode('live_instant.txt', 'live_renamed.txt', idA.uuid, unlockedA);
        await waitFor(
          () =>
            !fs.existsSync(path.join(vaultC.filesDir, 'live_instant.txt')) &&
            !dbC.getVaultNode('live_instant.txt') &&
            fs.existsSync(path.join(vaultC.filesDir, 'live_renamed.txt')) &&
            Boolean(dbC.getVaultNode('live_renamed.txt')),
          { desc: 'Peer C reflects live rename immediately' }
        );

        meshA.moveOrCopyNode('move', ['live_renamed.txt'], 'SyncSeed_Dir', 'overwrite', idA.uuid, unlockedA);
        await waitFor(
          () =>
            !fs.existsSync(path.join(vaultC.filesDir, 'live_renamed.txt')) &&
            !dbC.getVaultNode('live_renamed.txt') &&
            fs.existsSync(path.join(vaultC.filesDir, 'SyncSeed_Dir', 'live_renamed.txt')) &&
            Boolean(dbC.getVaultNode('SyncSeed_Dir/live_renamed.txt')),
          { desc: 'Peer C reflects live move immediately' }
        );

        meshA.deleteToTrash('SyncSeed_Dir/live_renamed.txt', idA.uuid, unlockedA);
        await waitFor(
          () =>
            !fs.existsSync(path.join(vaultC.filesDir, 'SyncSeed_Dir', 'live_renamed.txt')) &&
            !dbC.getVaultNode('SyncSeed_Dir/live_renamed.txt'),
          { desc: 'Peer C reflects live delete immediately' }
        );

        // 4. Clock-Skew Immune Offline Folder Delete (Lamport vault_tombstones)
        await meshC.stop();
        // Skew C's child node updated_at 120 seconds into the FUTURE compared to A!
        dbC.db.prepare('UPDATE vault_nodes SET updated_at = ? WHERE rel_path = ?').run(
          Date.now() + 120000,
          'ClockSkewDir/skew_child.txt'
        );
        meshA.deleteToTrash('ClockSkewDir', idA.uuid, unlockedA);

        await meshC.start();
        await meshC.connectManualPeer(`127.0.0.1:${meshA.wsPort}`);
        await waitFor(
          () =>
            !dbC.getVaultNode('ClockSkewDir') &&
            !dbC.getVaultNode('ClockSkewDir/skew_child.txt') &&
            !fs.existsSync(path.join(vaultC.filesDir, 'ClockSkewDir')),
          { timeoutMs: 10000, desc: 'Offline folder deletion with clock skew reconciles cleanly via vault_tombstones' }
        );
        await sleep(250);
        assert.strictEqual(dbA.getVaultNode('ClockSkewDir/skew_child.txt'), null, 'Deleted child must NOT resurrect on A');

        // 5. Unlocked password-protected folder propagation (C -> A via unlockProofs)
        const unlockCRes = meshC.verifyAndUnlockFolder('SecretSyncFolder', 'sync-secret-42', unlockedC);
        assert.strictEqual(unlockCRes.ok, true);
        const secretUpload = path.join(tempWorkDir, 'from_unlocked_c.txt');
        fs.writeFileSync(secretUpload, 'UNLOCKED_SECRET_UPLOAD_C_TO_A', 'utf8');
        const impUnlocked = await sandboxC.importOsPathsToVault(
          [secretUpload],
          'SecretSyncFolder',
          'overwrite',
          idC.uuid,
          unlockedC
        );
        assert.strictEqual(impUnlocked.ok, true);
        await waitFor(
          () => {
            const pA = path.join(vaultA.filesDir, 'SecretSyncFolder', 'from_unlocked_c.txt');
            return fs.existsSync(pA) && fs.readFileSync(pA, 'utf8') === 'UNLOCKED_SECRET_UPLOAD_C_TO_A';
          },
          { desc: 'Peer A accepts upload inside password-unlocked folder via unlockProofs' }
        );
      } finally {
        try { if (sandboxC) await sandboxC.cleanupAll(); } catch (_) {}
        try { if (mobileC) await mobileC.stop(); } catch (_) {}
        try { if (meshC) await meshC.stop(); } catch (_) {}
        try { dbC.close(); } catch (_) {}
        try { fs.rmSync(vaultC.vaultRoot, { recursive: true, force: true }); } catch (_) {}
      }
    });

    // -------------------------------------------------------------------------
    // 29. Arabic ZIP Filenames: Creation (Bit 11 + 0x7075), CP1256/CP720 Extract & Normalization
    // -------------------------------------------------------------------------
    await runStep('29. Arabic ZIP Filenames (UTF-8 + 0x7075 Creation, CP1256/CP720 Extract & Legacy Normalization)', async () => {
      const { execFileSync } = require('child_process');

      // 1. Create folder tree with nested Arabic folders & files and zip with zipDirectoryFast + mobileServer download
      const arSrcRoot = path.join(tempWorkDir, 'ArZipSrc');
      const arSub1 = path.join(arSrcRoot, 'مجلد عربي');
      const arSub2 = path.join(arSrcRoot, 'تقارير مالية 2026');
      fs.mkdirSync(arSub1, { recursive: true });
      fs.mkdirSync(arSub2, { recursive: true });
      fs.writeFileSync(path.join(arSub1, 'ملف اختبار.txt'), 'محتوى عربي سليم ١', 'utf8');
      fs.writeFileSync(path.join(arSub2, 'ملخص حسابات.txt'), 'محتوى عربي سليم ٢', 'utf8');

      const outZip = path.join(tempWorkDir, 'ar_created.zip');
      await zipDirectoryFast(arSrcRoot, outZip);

      // Verify raw AdmZip headers contain Bit 11 (0x0800), version >= 20, and valid 0x7075 extra field
      const inspectZip = new AdmZip(fs.readFileSync(outZip));
      const createdEntries = inspectZip.getEntries();
      assert(createdEntries.length >= 4);
      for (const ent of createdEntries) {
        const hasNonAscii = ent.rawEntryName.some((b) => b >= 0x80);
        if (hasNonAscii) {
          assert((ent.header.flags & 0x0800) !== 0, 'Non-ASCII ZIP entry must set Bit 11 (UTF-8 flag)');
          assert(ent.header.version >= 20, 'UTF-8 ZIP entry must set version needed >= 20');
          assert(ent.extra.includes(Buffer.from([0x75, 0x70])), 'Non-ASCII ZIP entry must carry Info-ZIP 0x7075 Unicode Path extra field');
        }
        assert.strictEqual(decodeZipEntryName(ent), String(ent.entryName).normalize('NFC'));
      }

      const arExtracted = path.join(tempWorkDir, 'ar_extracted');
      extractZipSafe(outZip, arExtracted);
      assert.strictEqual(fs.readFileSync(path.join(arExtracted, 'مجلد عربي', 'ملف اختبار.txt'), 'utf8'), 'محتوى عربي سليم ١');
      assert.strictEqual(fs.readFileSync(path.join(arExtracted, 'تقارير مالية 2026', 'ملخص حسابات.txt'), 'utf8'), 'محتوى عربي سليم ٢');

      // Also test Vault Arabic folder download via MobileServer endpoint
      await sandboxA.importOsPathsToVault([arSrcRoot], '', 'overwrite', idA.uuid, unlockedA);
      const vaultZipDl = await httpRequest(
        mobilePortA,
        'GET',
        '/api/vault/download?path=' + encodeURIComponent('ArZipSrc'),
        { token: mobileA.sessionToken }
      );
      assert.strictEqual(vaultZipDl.status, 200);
      const vaultZipPath = path.join(tempWorkDir, 'vault_dl_ar.zip');
      fs.writeFileSync(vaultZipPath, vaultZipDl.rawBuf);
      const vaultDlExt = path.join(tempWorkDir, 'vault_dl_extracted');
      extractZipSafe(vaultZipPath, vaultDlExt);
      assert.strictEqual(fs.readFileSync(path.join(vaultDlExt, 'مجلد عربي', 'ملف اختبار.txt'), 'utf8'), 'محتوى عربي سليم ١');

      // 2. Construct synthetic unflagged Legacy ZIPs (Bit 11 = 0, no 0x7075) in Windows-1256 AND CP720
      const buildLegacyRawZip = (items, encodeFn) => {
        const localParts = [];
        const cdParts = [];
        let off = 0;
        const crcTable = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
          let c = i;
          for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
          crcTable[i] = c >>> 0;
        }
        const crc32 = (b) => {
          let c = 0xffffffff;
          for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
          return (c ^ 0xffffffff) >>> 0;
        };
        for (const it of items) {
          const nameBuf = encodeFn(it.name);
          const dataBuf = Buffer.from(it.content, 'utf8');
          const c = crc32(dataBuf);
          const lfh = Buffer.alloc(30);
          lfh.writeUInt32LE(0x04034b50, 0);
          lfh.writeUInt16LE(10, 4);
          lfh.writeUInt16LE(0, 6); // Bit 11 = 0!
          lfh.writeUInt16LE(0, 8); // Store
          lfh.writeUInt32LE(0, 10);
          lfh.writeUInt32LE(c, 14);
          lfh.writeUInt32LE(dataBuf.length, 18);
          lfh.writeUInt32LE(dataBuf.length, 22);
          lfh.writeUInt16LE(nameBuf.length, 26);
          lfh.writeUInt16LE(0, 28);
          localParts.push(lfh, nameBuf, dataBuf);

          const cdh = Buffer.alloc(46);
          cdh.writeUInt32LE(0x02014b50, 0);
          cdh.writeUInt16LE(20, 4);
          cdh.writeUInt16LE(10, 6);
          cdh.writeUInt16LE(0, 8); // Bit 11 = 0!
          cdh.writeUInt16LE(0, 10);
          cdh.writeUInt32LE(0, 12);
          cdh.writeUInt32LE(c, 16);
          cdh.writeUInt32LE(dataBuf.length, 20);
          cdh.writeUInt32LE(dataBuf.length, 24);
          cdh.writeUInt16LE(nameBuf.length, 28);
          cdh.writeUInt16LE(0, 30);
          cdh.writeUInt16LE(0, 32);
          cdh.writeUInt16LE(0, 34);
          cdh.writeUInt16LE(0, 36);
          cdh.writeUInt32LE(0, 38);
          cdh.writeUInt32LE(off, 42);
          cdParts.push(cdh, nameBuf);

          off += 30 + nameBuf.length + dataBuf.length;
        }
        const cdBuf = Buffer.concat(cdParts);
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(0, 4);
        eocd.writeUInt16LE(0, 6);
        eocd.writeUInt16LE(items.length, 8);
        eocd.writeUInt16LE(items.length, 10);
        eocd.writeUInt32LE(cdBuf.length, 12);
        eocd.writeUInt32LE(off, 16);
        eocd.writeUInt16LE(0, 20);
        return Buffer.concat([...localParts, cdBuf, eocd]);
      };

      const encodeFromMap = (str, map) => {
        const bytes = [];
        for (const ch of str) {
          const code = ch.charCodeAt(0);
          if (code < 0x80) bytes.push(code);
          else if (map[code] !== undefined) bytes.push(map[code]);
          else throw new Error(`Char U+${code.toString(16)} not in test table`);
        }
        return Buffer.from(bytes);
      };

      const cp1256Map = {
        0x0621: 0xc1, 0x0622: 0xc2, 0x0623: 0xc3, 0x0624: 0xc4, 0x0625: 0xc5, 0x0626: 0xc6, 0x0627: 0xc7,
        0x0628: 0xc8, 0x0629: 0xc9, 0x062a: 0xca, 0x062b: 0xcb, 0x062c: 0xcc, 0x062d: 0xcd, 0x062e: 0xce,
        0x062f: 0xcf, 0x0630: 0xd0, 0x0631: 0xd1, 0x0632: 0xd2, 0x0633: 0xd3, 0x0634: 0xd4, 0x0635: 0xd5,
        0x0636: 0xd6, 0x0637: 0xd8, 0x0638: 0xd9, 0x0639: 0xda, 0x063a: 0xdb, 0x0641: 0xdd, 0x0642: 0xde,
        0x0643: 0xdf, 0x0644: 0xe1, 0x0645: 0xe3, 0x0646: 0xe4, 0x0647: 0xe5, 0x0648: 0xe6, 0x0649: 0xec,
        0x064a: 0xed,
      };
      const cp720Map = {
        0x0621: 0x98, 0x0622: 0x99, 0x0623: 0x9a, 0x0624: 0x9b, 0x0625: 0x9d, 0x0626: 0x9e, 0x0627: 0x9f,
        0x0628: 0xa0, 0x0629: 0xa1, 0x062a: 0xa2, 0x062b: 0xa3, 0x062c: 0xa4, 0x062d: 0xa5, 0x062e: 0xa6,
        0x062f: 0xa7, 0x0630: 0xa8, 0x0631: 0xa9, 0x0632: 0xaa, 0x0633: 0xab, 0x0634: 0xac, 0x0635: 0xad,
        0x0636: 0xe0, 0x0637: 0xe1, 0x0638: 0xe2, 0x0639: 0xe3, 0x063a: 0xe4, 0x0641: 0xe5, 0x0642: 0xe7,
        0x0643: 0xe8, 0x0644: 0xe9, 0x0645: 0xea, 0x0646: 0xeb, 0x0647: 0xec, 0x0648: 0xed, 0x0649: 0xee,
        0x064a: 0xef,
      };

      const cp1256ZipPath = path.join(tempWorkDir, 'legacy_cp1256.zip');
      fs.writeFileSync(
        cp1256ZipPath,
        buildLegacyRawZip(
          [{ name: 'مجلد_عربي/ملف_بيانات_2026.txt', content: 'WINDOWS_1256_OK' }],
          (s) => encodeFromMap(s, cp1256Map)
        )
      );
      const cp720ZipPath = path.join(tempWorkDir, 'legacy_cp720.zip');
      fs.writeFileSync(
        cp720ZipPath,
        buildLegacyRawZip(
          [{ name: 'فواتير_العملاء/تقرير_شهري.txt', content: 'DOS_CP720_OK' }],
          (s) => encodeFromMap(s, cp720Map)
        )
      );

      // Extract directly with extractZipSafe
      const ext1256 = path.join(tempWorkDir, 'ext_1256');
      const ext720 = path.join(tempWorkDir, 'ext_720');
      extractZipSafe(cp1256ZipPath, ext1256);
      extractZipSafe(cp720ZipPath, ext720);
      assert.strictEqual(fs.readFileSync(path.join(ext1256, 'مجلد_عربي', 'ملف_بيانات_2026.txt'), 'utf8'), 'WINDOWS_1256_OK');
      assert.strictEqual(fs.readFileSync(path.join(ext720, 'فواتير_العملاء', 'تقرير_شهري.txt'), 'utf8'), 'DOS_CP720_OK');

      // Normalize CP720 via prepareDirectChatAttachment (leaves original untouched!)
      const origCp720Sha = sha256File(cp720ZipPath);
      const prepBlob = await sandboxA.prepareDirectChatAttachment(cp720ZipPath);
      assert.strictEqual(sha256File(cp720ZipPath), origCp720Sha, 'Original OS zip must stay untouched');
      const blobDisk = path.join(vaultA.chatBlobsDir, prepBlob.blobId, prepBlob.fileName);
      assert.strictEqual(sha256File(blobDisk), prepBlob.sha256);

      // Normalize CP1256 in place via normalizeLegacyZipUtf8IfNeeded
      const normRes = normalizeLegacyZipUtf8IfNeeded(cp1256ZipPath);
      assert.strictEqual(normRes.normalized, true);
      assert.strictEqual(normalizeLegacyZipUtf8IfNeeded(cp1256ZipPath).normalized, false, 'Second pass must be no-op');

      // Verify third-party standard Python zipfile decodes our generated & normalized archives identically
      try {
        const pyNames = execFileSync(
          'python3',
          [
            '-c',
            'import zipfile,sys,json; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps([(i.filename, i.flag_bits & 0x800 != 0) for i in z.infolist()]))',
            cp1256ZipPath,
          ],
          { encoding: 'utf8' }
        );
        const parsedPy = JSON.parse(pyNames.trim());
        assert.deepStrictEqual(parsedPy, [['مجلد_عربي/ملف_بيانات_2026.txt', true]]);

        const pyBlob = execFileSync(
          'python3',
          [
            '-c',
            'import zipfile,sys,json; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps([(i.filename, i.flag_bits & 0x800 != 0) for i in z.infolist()]))',
            blobDisk,
          ],
          { encoding: 'utf8' }
        );
        const parsedBlobPy = JSON.parse(pyBlob.trim());
        assert.deepStrictEqual(parsedBlobPy, [['فواتير_العملاء/تقرير_شهري.txt', true]]);
      } catch (pyErr) {
        if (pyErr.code !== 'ENOENT') throw pyErr;
      }
    });

    console.log(`\nALL ${passed} INTEGRATION TEST SUITES PASSED (100%)!`);
  } finally {
    try { if (sandboxA) await sandboxA.cleanupAll(); } catch (_) {}
    try { if (sandboxB) await sandboxB.cleanupAll(); } catch (_) {}
    try { if (mobileA) await mobileA.stop(); } catch (_) {}
    try { if (mobileB) await mobileB.stop(); } catch (_) {}
    try { if (meshA) await meshA.stop(); } catch (_) {}
    try { if (meshB) await meshB.stop(); } catch (_) {}
    try { dbA.close(); } catch (_) {}
    try { dbB.close(); } catch (_) {}
    try { fs.rmSync(vaultA.vaultRoot, { recursive: true, force: true }); } catch (_) {}
    try { fs.rmSync(vaultB.vaultRoot, { recursive: true, force: true }); } catch (_) {}
    try { fs.rmSync(tempWorkDir, { recursive: true, force: true }); } catch (_) {}
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\nINTEGRATION TEST FAILED:', err);
    process.exit(1);
  });
