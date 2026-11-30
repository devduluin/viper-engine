import { after, test } from 'node:test';
import { createDatabase } from './database.js';
import type { IsolatedDatabase } from './database.js';
import { teamCase } from '../sub-agent-team.js';

const databases: IsolatedDatabase[] = [];
after(async () => { await Promise.all(databases.map(database => database.drop())); });

test('PostgreSQL: a run spawns two sub-agents, parks without a worker, is woken by the database and summarizes both reports', async () => {
  const database = await createDatabase();
  databases.push(database);
  await teamCase(database.pool);
});
