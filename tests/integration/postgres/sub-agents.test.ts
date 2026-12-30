import { after, test } from 'node:test';
import { createDatabase } from './database.js';
import type { IsolatedDatabase } from './database.js';
import { teamCase } from '../sub-agent-team.js';

const databases: IsolatedDatabase[] = [];
after(async () => { await Promise.all(databases.map(database => database.drop())); });

test('PostgreSQL: restarting the host while a parent waits preserves both child reports', async () => {
  const database = await createDatabase();
  databases.push(database);
  await teamCase(database.pool, 4, true);
});
