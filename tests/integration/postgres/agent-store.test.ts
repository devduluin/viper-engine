import { after, test } from 'node:test';
import { apiDatabase } from '../../../src/bootstrap/api-database.js';
import { createDatabase } from './database.js';
import type { IsolatedDatabase } from './database.js';
import { agentStoreCases } from '../agent-store-cases.js';

const databases: IsolatedDatabase[] = [];
after(async () => { await Promise.all(databases.map(database => database.drop())); });

test('PostgreSQL AgentRunStore: spawn, idempotency, tree counts, awaits, final text, hidden child conversations', async () => {
  const database = await createDatabase();
  databases.push(database);
  await agentStoreCases(apiDatabase(database.pool, () => 1_800_000_000_000));
});
