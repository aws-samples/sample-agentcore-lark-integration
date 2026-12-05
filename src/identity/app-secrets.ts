// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * Feishu AppSecrets in Secrets Manager (design 9.1, 11): one secret per bot, named `agentcore-feishu-bot/app/<appId>`.
 * bots.json keeps only the secret ARN. The instance role may manage secrets under this prefix only (infra/lib/stack.ts).
 */
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  ResourceExistsException,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import type { BotConfig } from '../config/bots-store.ts';

export const APP_SECRET_PREFIX = 'agentcore-feishu-bot/app/';

export interface AppSecretStore {
  /** SecretString of the given secret (ARN or name) */
  get(secretId: string): Promise<string>;
  /** Create or update the secret of this app; returns its ARN */
  put(appId: string, value: string): Promise<string>;
  /** Schedule deletion (7-day recovery window) */
  remove(secretId: string): Promise<void>;
}

export function secretsManagerAppSecrets(client: SecretsManagerClient): AppSecretStore {
  return {
    async get(secretId) {
      const r = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
      if (!r.SecretString) throw new Error(`secret ${secretId} 没有 SecretString`);
      return r.SecretString;
    },
    async put(appId, value) {
      const name = APP_SECRET_PREFIX + appId;
      try {
        const r = await client.send(
          new CreateSecretCommand({
            Name: name,
            SecretString: value,
            Description: `Feishu/Lark AppSecret of bot ${appId} (agentcore-chat-bridge)`,
            Tags: [{ Key: 'agentcore-chat-bridge:appId', Value: appId }],
          }),
        );
        return r.ARN!;
      } catch (e) {
        if (!(e instanceof ResourceExistsException)) throw e;
        // Registering the same app again: keep the secret and store the new value as AWSCURRENT
        const r = await client.send(new PutSecretValueCommand({ SecretId: name, SecretString: value }));
        return r.ARN!;
      }
    },
    async remove(secretId) {
      await client.send(new DeleteSecretCommand({ SecretId: secretId, RecoveryWindowInDays: 7 }));
    },
  };
}

/** AppSecret of a bot, read from Secrets Manager (trimmed: a value written with `--secret-string file://` may end with a newline) */
export async function appSecretOf(store: AppSecretStore, bot: BotConfig): Promise<string> {
  return (await store.get(bot.appSecretArn)).trim();
}
