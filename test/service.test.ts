// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Service, type Connection, type ServiceDeps } from '../src/app/service.ts';
import { emptyBotsFile, writeBotsFileAtomic, type BotConfig, type BotsFile } from '../src/config/bots-store.ts';
import type { CognitoApi } from '../src/identity/cognito.ts';
import type { ConnectionHandlers } from '../src/lark/connection.ts';
import { readStatus, STATUS_STALE_MS, type ServiceStatus } from '../src/store/status-file.ts';
import { FakeLark, sseFetch } from './fakes.ts';

const ARN = 'arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/a-1';
const secretArn = (appId: string) => `arn:aws:secretsmanager:us-west-2:123456789012:secret:agentcore-feishu-bot/app/${appId}-AbCdEf`;
const bot = (appId: string, over: Partial<BotConfig> = {}): BotConfig => ({
  appId,
  appSecretArn: secretArn(appId),
  appName: appId,
  agents: [{ alias: 'default', runtimeArn: ARN, qualifier: 'DEFAULT', clientId: `c-${appId}`, status: 'ready', verifiedAt: null }],
  defaultAgent: 'default',
  admins: ['on_admin'],
  allowedUsers: [],
  allowAll: false,
  turnTimeoutSec: 600,
  createdAt: '',
  ...over,
});
let passwordAuths = 0;
const cognito: CognitoApi = {
  getUser: async () => ({ status: 'CONFIRMED', enabled: true }),
  createUser: async () => {},
  setPermanentPassword: async () => {},
  passwordAuth: async () => (passwordAuths++, { accessToken: 'jwt', refreshToken: 'r', expiresInSec: 900 }),
  refreshAuth: async () => ({ accessToken: 'jwt', expiresInSec: 900 }),
};

class FakeConn implements Connection {
  state: Connection['state'] = 'connected';
  since = new Date().toISOString();
  closed = false;
  readonly appId: string;
  readonly secret: string;
  readonly h: ConnectionHandlers;
  constructor(appId: string, secret: string, h: ConnectionHandlers) {
    this.appId = appId;
    this.secret = secret;
    this.h = h;
  }
  close() {
    this.closed = true;
    this.state = 'disconnected';
  }
}

function setup(bots: BotConfig[], fetchImpl: typeof fetch) {
  const dir = mkdtempSync(join(tmpdir(), 'afb-svc-'));
  const botsJsonPath = join(dir, 'bots.json');
  const file = (b: BotConfig[]): BotsFile => ({ ...emptyBotsFile({ userPoolId: 'us-west-2_x', hmacSecretArn: 'arn:s' }), bots: b });
  writeBotsFileAtomic(botsJsonPath, file(bots));
  const conns: FakeConn[] = [];
  const apis = new Map<string, FakeLark>();
  let secretFetches = 0;
  let hmac = 'k'.repeat(40);
  let secretsGate: Promise<void> | null = null;
  // In-memory Secrets Manager for AppSecrets: ARN → value
  const appSecrets = new Map<string, string>(bots.filter((b) => b.appSecretArn).map((b) => [b.appSecretArn!, 's1']));
  const deps: ServiceDeps = {
    botsJsonPath,
    dbPath: join(dir, 'data.db'),
    statusPath: join(dir, 'status.json'),
    secretFetcher: () => ({ fetch: async (s) => (s === 'AWSCURRENT' ? (secretFetches++, hmac) : null) }),
    appSecrets: () => ({
      get: async (id) => {
        if (secretsGate) await secretsGate;
        const v = appSecrets.get(id);
        if (v === undefined) throw new Error(`no secret ${id}`);
        return v;
      },
      put: async (appId, value) => (appSecrets.set(secretArn(appId), value), secretArn(appId)),
      remove: async (id) => void appSecrets.delete(id),
    }),
    cognito: () => cognito,
    larkApi: (b) => {
      const a = new FakeLark();
      apis.set(b.appId, a);
      return a;
    },
    connect: (b, appSecret, h) => {
      const c = new FakeConn(b.appId, appSecret, h);
      conns.push(c);
      return c;
    },
    fetchImpl,
    registerApp: async ({ onUrl }) => {
      onUrl('https://open.feishu.cn/page/register?x=1', 600);
      return { appId: 'cli_new', appSecret: 'newsecret', openId: 'ou_new' };
    },
    unionIdFromOpenId: async () => 'on_admin',
    createBindingClient: async () => 'client-new',
    shutdownGraceMs: 50,
    streamMinIntervalMs: 0,
  };
  const svc = new Service(deps);
  return {
    svc,
    conns,
    apis,
    deps,
    appSecrets,
    secretFetches: () => secretFetches,
    setHmac: (v: string) => (hmac = v),
    holdSecrets: (p: Promise<void> | null) => (secretsGate = p),
    write: (b: BotConfig[]) => writeBotsFileAtomic(botsJsonPath, file(b)),
    status: () => JSON.parse(readFileSync(deps.statusPath, 'utf8')) as ServiceStatus,
  };
}

let n = 0;
const msg = (text: string) => ({
  event_id: `e${++n}`,
  sender: { sender_id: { union_id: 'on_admin' }, sender_type: 'user', tenant_key: 'tk' },
  message: { message_id: `om${n}`, chat_id: 'oc', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }) },
});
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe('Service', () => {
  it('启动：每个 bot 一条连接，status.json 写入并可读', async () => {
    const t = setup([bot('cli_a'), bot('cli_b')], sseFetch([{ type: 'done' }]));
    await t.svc.start();
    expect(t.conns.map((c) => c.appId)).toEqual(['cli_a', 'cli_b']);
    await tick();
    const s = t.status();
    expect(s.bots.map((b) => [b.appId, b.connection])).toEqual([['cli_a', 'connected'], ['cli_b', 'connected']]);
    expect(readStatus(t.deps.statusPath).kind).toBe('fresh');
    expect(readStatus(t.deps.statusPath, Date.now() + STATUS_STALE_MS + 1000).kind).toBe('stale');
    await t.svc.stop();
  });

  it('消息经长连接进入并完成一轮；活跃会话计入 status', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const t = setup([bot('cli_a')], sseFetch([{ type: 'text', delta: 'hi' }], { hold }));
    await t.svc.start();
    await t.conns[0]!.h.onMessage(msg('hello'));
    await tick();
    expect(t.status().bots[0]!.activeSessions).toBe(1);
    release();
    await tick(60);
    expect(t.status().bots[0]!.activeSessions).toBe(0);
    expect(JSON.stringify(t.apis.get('cli_a')!.ops('cardUpdate').at(-1)!.args[1])).toContain('已完成');
    await t.svc.stop();
  });

  it('SIGHUP 重载：新增连上、删除断开、换 secret 重连、配置更新；HMAC 密钥重读', async () => {
    const t = setup([bot('cli_a'), bot('cli_b')], sseFetch([{ type: 'done' }]));
    await t.svc.start();
    const fetches = t.secretFetches();
    t.appSecrets.set(secretArn('cli_c'), 's1');
    t.appSecrets.set(secretArn('cli_b'), 's2');
    t.write([bot('cli_a', { appName: 'renamed' }), bot('cli_c'), bot('cli_b')].reverse());
    expect(await t.svc.reload()).toBe(true);
    expect([...t.svc.running.keys()].sort()).toEqual(['cli_a', 'cli_b', 'cli_c']);
    expect(t.conns.find((c) => c.appId === 'cli_a')!.closed).toBe(false);
    expect(t.svc.runtime('cli_a')!.config.appName).toBe('renamed');
    const bConns = t.conns.filter((c) => c.appId === 'cli_b');
    expect(bConns.map((c) => [c.secret, c.closed])).toEqual([['s1', true], ['s2', false]]);
    expect(t.secretFetches()).toBe(fetches + 1);
    t.write([bot('cli_c')]);
    await t.svc.reload();
    expect([...t.svc.running.keys()]).toEqual(['cli_c']);
    expect(t.conns.filter((c) => c.appId !== 'cli_c').every((c) => c.closed)).toBe(true);
    await t.svc.stop();
  });

  it('AppSecret 读不到时重载失败，继续用旧配置', async () => {
    const t = setup([bot('cli_a'), bot('cli_old')], sseFetch([{ type: 'done' }]));
    await t.svc.start();
    t.write([bot('cli_a'), bot('cli_missing')]);
    expect(await t.svc.reload()).toBe(false);
    expect([...t.svc.running.keys()].sort()).toEqual(['cli_a', 'cli_old']);
    await t.svc.stop();
  });

  it('重载进行中又改了配置（例如撤销管理员）：再重载一次，改动不会丢', async () => {
    const t = setup([bot('cli_a', { admins: ['on_admin', 'on_x'] })], sseFetch([{ type: 'done' }]));
    await t.svc.start();
    let release!: () => void;
    t.holdSecrets(new Promise<void>((r) => (release = r)));
    const first = t.svc.reload(); // has read bots.json and waits for the AppSecrets
    t.write([bot('cli_a', { admins: ['on_admin'] })]);
    const second = t.svc.reload();
    t.holdSecrets(null);
    release();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(t.svc.running.get('cli_a')!.runtime.config.admins).toEqual(['on_admin']);
    await t.svc.stop();
  });

  it('bots.json 不合法时重载失败；改好之后再重载能成功（失败不能让重载卡死）', async () => {
    const t = setup([bot('cli_a')], sseFetch([{ type: 'done' }]));
    await t.svc.start();
    writeFileSync(t.deps.botsJsonPath, '{ not json');
    expect(await t.svc.reload()).toBe(false);
    t.write([bot('cli_a'), bot('cli_b')]);
    t.appSecrets.set(secretArn('cli_b'), 's2');
    expect(await t.svc.reload()).toBe(true);
    expect([...t.svc.running.keys()].sort()).toEqual(['cli_a', 'cli_b']);
    await t.svc.stop();
  });

  it('HMAC 密钥变化后重载：丢掉所有缓存的 token，下一轮用新密码重新认证', async () => {
    const t = setup([bot('cli_a')], sseFetch([{ type: 'done' }]));
    await t.svc.start();
    await t.conns[0]!.h.onMessage(msg('一'));
    await tick();
    await t.conns[0]!.h.onMessage(msg('二'));
    await tick();
    const before = passwordAuths;
    expect(await t.svc.reload()).toBe(true); // same key: the cache is kept
    await t.conns[0]!.h.onMessage(msg('三'));
    await tick();
    expect(passwordAuths).toBe(before);
    t.setHmac('n'.repeat(40));
    expect(await t.svc.reload()).toBe(true);
    await t.conns[0]!.h.onMessage(msg('四'));
    await tick();
    expect(passwordAuths).toBe(before + 1);
    await t.svc.stop();
  });

  it('重载时进行中的轮次不受影响', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const t = setup([bot('cli_a')], sseFetch([{ type: 'text', delta: 'partial' }], { hold }));
    await t.svc.start();
    await t.conns[0]!.h.onMessage(msg('x'));
    await tick();
    t.write([bot('cli_a', { appName: 'changed' })]);
    await t.svc.reload();
    release();
    await tick(60);
    expect(JSON.stringify(t.apis.get('cli_a')!.ops('cardUpdate').at(-1)!.args[1])).toContain('已完成');
    await t.svc.stop();
  });

  it('新配置不合法时保持旧配置', async () => {
    const t = setup([bot('cli_a')], sseFetch([{ type: 'done' }]));
    await t.svc.start();
    writeFileSync(t.deps.botsJsonPath, '{"schemaVersion":1,"settings":{},"bots":[]}');
    expect(await t.svc.reload()).toBe(false);
    expect([...t.svc.running.keys()]).toEqual(['cli_a']);
    expect(t.conns[0]!.closed).toBe(false);
    await t.svc.stop();
  });

  it('SIGTERM 停机：断开连接；超时的轮次标"服务重启"，排队的标"未执行，请重发"', async () => {
    const t = setup([bot('cli_a')], sseFetch([{ type: 'text', delta: 'partial' }], { hold: new Promise(() => {}) }));
    await t.svc.start();
    await t.conns[0]!.h.onMessage(msg('one'));
    await tick();
    await t.conns[0]!.h.onMessage(msg('two'));
    await tick();
    await t.svc.stop();
    await tick();
    const api = t.apis.get('cli_a')!;
    expect(t.conns[0]!.closed).toBe(true);
    expect(JSON.stringify(api.ops('cardUpdate').at(-1)!.args[1])).toContain('服务重启');
    expect(JSON.stringify(api.ops('patchCard').at(-1)!.args[1])).toContain('未执行，请重发');
    expect(t.status().bots[0]!.connection).toBe('disconnected');
    // No longer accepted after shutdown
    expect(t.svc.queues.enqueue('k', { run: async () => {} })).toEqual({ status: 'closed' });
  });
});

describe('Service：/newbot 与定时任务', () => {
  it('/newbot：私聊发链接卡片 → 写入新 bot（沿用当前智能体，pending）→ 建连接 → 发结果', async () => {
    const t = setup([bot('cli_a')], sseFetch([{ type: 'done' }]));
    await t.svc.start();
    await t.conns[0]!.h.onMessage(msg('/newbot 测试二号'));
    await tick(80);
    const cards = t.apis.get('cli_a')!.ops('sendCard').map((c) => JSON.stringify(c.args[1]));
    expect(cards.some((c) => c.includes('确认创建') && c.includes('https://open.feishu.cn/page/register'))).toBe(true);
    expect(cards.some((c) => c.includes('已创建：测试二号') && c.includes('client-new') && c.includes('bind --verify cli_new default'))).toBe(true);
    const nb = JSON.parse(readFileSync(t.deps.botsJsonPath, 'utf8')).bots.find((b: BotConfig) => b.appId === 'cli_new');
    expect(nb).toMatchObject({ appName: '测试二号', admins: ['on_admin'], defaultAgent: 'default', agents: [{ alias: 'default', runtimeArn: ARN, clientId: 'client-new', status: 'pending' }] });
    // The AppSecret is stored in Secrets Manager; bots.json keeps only the ARN
    expect(nb.appSecretArn).toBe(secretArn('cli_new'));
    expect(nb).not.toHaveProperty('appSecret');
    expect(readFileSync(t.deps.botsJsonPath, 'utf8')).not.toContain('newsecret');
    expect(t.appSecrets.get(secretArn('cli_new'))).toBe('newsecret');
    expect(t.conns.map((c) => c.appId)).toContain('cli_new');
    await t.svc.stop();
  });

  it('到期的定时任务由服务执行，并算好下次时间', async () => {
    const t = setup([bot('cli_a')], sseFetch([{ type: 'done' }]));
    await t.svc.start();
    await t.conns[0]!.h.onMessage(msg('/schedule add 每 10 分钟 汇报一下'));
    await tick();
    expect(await t.svc.runDueSchedules(Date.now() + 11 * 60_000)).toBe(1);
    await tick(60);
    expect(t.apis.get('cli_a')!.ops('cardUpdate').some((c) => JSON.stringify(c.args[1]).includes('定时任务'))).toBe(true);
    expect(await t.svc.runDueSchedules(Date.now() + 12 * 60_000)).toBe(0);
    await t.svc.stop();
  });
});
