import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDb, type Db } from '../src/db/index.ts';
import { encryptSecret, decryptSecret, isEncrypted, loadOrCreateSecretsKey } from '../src/secrets.ts';
import { decryptSettingValue, encryptSettingUpsert, migratePlaintextSecrets } from '../src/secretStore.ts';
import { readAccountCreds, writeAccountCreds, effectiveCredentials } from '../src/adapters/accountCreds.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';

function withTempDataDir(fn: (dataDir: string, db: Db) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icpc-secrets-'));
  const db = createDb(':memory:');
  try {
    fn(dir, db);
  } finally {
    db.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows 句柄释放滞后：留给系统临时目录清理
    }
  }
}

test('encryptSecret / decryptSecret roundtrip；损坏密文返回 null', () => {
  const key = loadOrCreateSecretsKey({ dataDir: os.tmpdir() } as never);
  const plain = '_uid=1892580; __client_id=abc; C3VK=tok';
  const enc = encryptSecret(plain, key);
  assert.ok(isEncrypted(enc));
  assert.notEqual(enc, plain);
  assert.equal(decryptSecret(enc, key), plain);
  assert.equal(decryptSecret('not-cipher', key), null);
  assert.equal(decryptSecret('enc:v1.bad.bad.bad', key), null);
});

test('migratePlaintextSecrets：明文 cookie.* / accountCreds.* 转密文，幂等', () => {
  withTempDataDir((dir, db) => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('cookie.luogu', '_uid=plain')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('accountCreds.luogu', ?)").run(
      JSON.stringify({ u1: { cookie: 'slot-cookie' } }),
    );
    db.prepare("INSERT INTO settings (key, value) VALUES ('accountCreds.migrated.luogu', '1')").run(); // 台账不是秘密，不加密
    db.prepare("INSERT INTO settings (key, value) VALUES ('ai.apiKey', 'sk-test')").run(); // 不在迁移范围

    const cfg = { ...DEFAULT_CONFIG, dataDir: dir };
    const n = migratePlaintextSecrets(db, cfg);
    assert.equal(n, 2);

    const cookieRaw = (
      db.prepare("SELECT value FROM settings WHERE key='cookie.luogu'").get() as { value: string }
    ).value;
    assert.ok(isEncrypted(cookieRaw));
    assert.equal(decryptSettingValue(cookieRaw, cfg), '_uid=plain');

    const slotRaw = (
      db.prepare("SELECT value FROM settings WHERE key='accountCreds.luogu'").get() as { value: string }
    ).value;
    assert.ok(isEncrypted(slotRaw));
    const slots = readAccountCreds(db, 'luogu', undefined, cfg);
    assert.equal(slots.u1?.cookie, 'slot-cookie');

    // 台账与 AI key 不动
    assert.equal(
      (
        db.prepare("SELECT value FROM settings WHERE key='accountCreds.migrated.luogu'").get() as {
          value: string;
        }
      ).value,
      '1',
    );
    assert.equal(
      (db.prepare("SELECT value FROM settings WHERE key='ai.apiKey'").get() as { value: string }).value,
      'sk-test',
    );

    // 幂等：再跑一遍不再计数
    assert.equal(migratePlaintextSecrets(db, cfg), 0);
  });
});

test('writeAccountCreds 加密落库 / readAccountCreds 解密读回；无 cfg 写明文兼容', () => {
  withTempDataDir((dir, db) => {
    const cfg = { ...DEFAULT_CONFIG, dataDir: dir };
    writeAccountCreds(db, 'luogu', { u1: { cookie: 'secret-cookie' } }, cfg);
    const raw = (
      db.prepare("SELECT value FROM settings WHERE key='accountCreds.luogu'").get() as { value: string }
    ).value;
    assert.ok(isEncrypted(raw));
    assert.equal(readAccountCreds(db, 'luogu', undefined, cfg).u1?.cookie, 'secret-cookie');
    // 没传 cfg 读密文 → 按未配置（不能把密文当 Cookie）
    assert.deepEqual(readAccountCreds(db, 'luogu'), {});

    // 无 cfg 写（历史调用点/测试）：明文落库，读取兼容
    writeAccountCreds(db, 'qoj', { u2: { cookie: 'plain-slot' } });
    assert.equal(readAccountCreds(db, 'qoj', undefined, cfg).u2?.cookie, 'plain-slot');
  });
});

test('effectiveCredentials 走解密后的账号槽位', () => {
  withTempDataDir((dir, db) => {
    const cfg = { ...DEFAULT_CONFIG, dataDir: dir };
    writeAccountCreds(db, 'luogu', { alice: { cookie: '_uid=alice' } }, cfg);
    const creds = effectiveCredentials(db, 'luogu', 'alice', undefined, cfg);
    assert.equal(creds.cookie, '_uid=alice');
    assert.equal(creds.ua, undefined);
    // 未配置的账号：空
    assert.equal(effectiveCredentials(db, 'luogu', 'bob', undefined, cfg).cookie, undefined);
  });
});

test('encryptSettingUpsert / decryptSettingValue 基本语义', () => {
  withTempDataDir((dir, db) => {
    const cfg = { dataDir: dir } as never;
    encryptSettingUpsert(db, 'cookie.qoj', 'UOJSESSID=tok', cfg);
    const raw = (db.prepare("SELECT value FROM settings WHERE key='cookie.qoj'").get() as { value: string })
      .value;
    assert.ok(isEncrypted(raw));
    assert.equal(decryptSettingValue(raw, cfg), 'UOJSESSID=tok');
    // 明文值原样返回（升级库兼容）
    assert.equal(decryptSettingValue('plain', cfg), 'plain');
    assert.equal(decryptSettingValue(undefined, cfg), null);
  });
});
