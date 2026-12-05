import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';

const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
dotenv.config({path:path.join(root,'.env'),override:true});
const connectionString=process.env.DATABASE_URL;
if (!connectionString) throw new Error('Configure the test PostgreSQL connection.');
if (new URL(connectionString).searchParams.has('options')) throw new Error('Use a test database URL without a search-path override.');
const schema='sudhi_test_'+crypto.randomBytes(12).toString('hex');
const admin=new pg.Client({connectionString});
await admin.connect();
let created=false;
try {
  await admin.query('CREATE SCHEMA '+schema);
  created=true;
  process.env.PGOPTIONS='-c search_path='+schema;
  const probe=new pg.Client({connectionString});
  await probe.connect();
  try {
    if ((await probe.query('SELECT current_schema() AS schema')).rows[0].schema!==schema) throw new Error('Test schema was not isolated.');
  } finally { await probe.end(); }
  const code=await new Promise((resolve,reject)=>{
    const run=spawn(process.execPath,[path.join(root,'node_modules','vitest','vitest.mjs'),'run','--no-file-parallelism',...process.argv.slice(2)],
      {cwd:root,env:process.env,stdio:'inherit',windowsHide:true});
    run.on('error',reject);
    run.on('exit',value=>resolve(value??1));
  });
  process.exitCode=Number(code);
} finally {
  try { if(created) await admin.query('DROP SCHEMA '+schema+' CASCADE'); }
  finally { await admin.end(); }
}
