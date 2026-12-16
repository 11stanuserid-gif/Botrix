'use strict';
// Local verification: serve test form, run smart engine against it headlessly.
// Simulates a Telegram user answering each prompt.
const http = require('http');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, 'test-form.html'), 'utf8');
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); });

const ANSWERS = {
  mobile: '9876543210',
  otp: '123456',
  name: 'Test User',
  email: 'test@example.com',
  dob: '15/08/2000',
  checkbox: 'YES',
  password: 'secret123',
  pincode: '500032',
  text: 'test',
};

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const db = require('../src/db');
  db.setSetting('target_url', `http://127.0.0.1:${port}/`);
  const { runFlow } = require('../src/engine');

  console.log('--- TEST RUN (fields detect only) ---');
  const test = await runFlow({ testOnly: true, ask: async () => null, progress: (t) => console.log('progress:', t) });
  console.log(test.summary);

  console.log('\n--- FULL RUN (simulated user) ---');
  const asked = [];
  const result = await runFlow({
    progress: (t) => console.log('progress:', t),
    ask: async (prompt, field) => {
      asked.push(field.kind);
      console.log(`BOT PUCHHA [${field.kind}]: ${prompt.split('\n')[0]}`);
      return ANSWERS[field.kind] || 'test';
    },
  });
  console.log('\nSteps:', JSON.stringify(result.steps, null, 1));
  console.log('Fields asked in order:', asked.join(' -> '));
  console.log('Result ok:', result.ok);
  console.log('Summary:', result.summary);
  console.log('Screenshot bytes:', result.screenshot ? result.screenshot.length : 0);
  server.close();
  process.exit(result.ok && asked.join(',') === 'mobile,otp,name,email,dob,checkbox' ? 0 : 1);
});
