import fs from 'node:fs';
let s = fs.readFileSync('tests/remote-gate.test.mjs','utf8');
// 统一会话适配：两处 viewer HTTP 场景（R1f 与 M9）各自建立会话 + M9 独立端口段
// R1f 块（21400 段）
const r1Anchor = "  assert.equal(up, true, 'viewer 未按预期启动');";
const r1Idx = s.indexOf(r1Anchor);
if (r1Idx < 0) { console.error('r1 anchor miss'); process.exit(1); }
const r1Insert = `
  // SEC-PORT-01：建立会话（0600 凭证文件 → ?s= → Set-Cookie）
  let sessionCookie = '';
  {
    let sess = null;
    const dSess = Date.now() + 5000;
    while (Date.now() < dSess && !sess) { try { sess = JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8')); } catch {} if (!sess) await new Promise((r) => setTimeout(r, 150)); }
    if (sess?.token) {
      const boot = await fetch(\`\${base}/?s=\${encodeURIComponent(sess.token)}\`, { redirect: 'manual' });
      sessionCookie = (boot.headers.get('set-cookie') ?? '').split(';')[0];
    }
  }`;
s = s.slice(0, r1Idx + r1Anchor.length) + r1Insert + s.slice(r1Idx + r1Anchor.length);
s = s.split("await (await fetch(`http://127.0.0.1:${port}/api/profile/refresh`, { method: 'POST' })).json()").join("await (await fetch(`http://127.0.0.1:${port}/api/profile/refresh`, { method: 'POST', headers: sessionCookie ? { Cookie: sessionCookie } : {} })).json()");
s = s.split("await (await fetch(`http://127.0.0.1:${port}/api/conflicts`)).json()").join("await (await fetch(`http://127.0.0.1:${port}/api/conflicts`, { headers: sessionCookie ? { Cookie: sessionCookie } : {} })).json()");
// M9 块（21600 段第二处）独立端口 + 会话
const allPorts = [...s.matchAll(/const port = 21600 \+ \(process\.pid % 400\);/g)].map((m) => m.index);
if (allPorts.length < 2) { console.error('m9 port miss, count=', allPorts.length); process.exit(1); }
const m9Idx = allPorts[1];
const m9New = 'const port = 24600 + (process.pid % 400); // SEC-PORT-01：独立端口段（避开同段其他 viewer 竞态）';
s = s.slice(0, m9Idx) + m9New + s.slice(m9Idx + 'const port = 21600 + (process.pid % 400);'.length);
// M9 的 up 断言（24600 段之后第一个 viewer 未按预期启动）
const m9UpAnchor = s.indexOf("assert.equal(up, true, 'viewer 未按预期启动');", m9Idx);
if (m9UpAnchor < 0) { console.error('m9 up miss'); process.exit(1); }
const m9UpEnd = s.indexOf('\n', m9UpAnchor);
const m9Insert = `
  // SEC-PORT-01：建立会话（0600 凭证文件 → ?s= → Set-Cookie）
  let sessionCookie2 = '';
  {
    let sess = null;
    const dSess = Date.now() + 5000;
    while (Date.now() < dSess && !sess) { try { sess = JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8')); } catch {} if (!sess) await new Promise((r) => setTimeout(r, 150)); }
    if (sess?.token) {
      const boot = await fetch(\`\${base}/?s=\${encodeURIComponent(sess.token)}\`, { redirect: 'manual' });
      sessionCookie2 = (boot.headers.get('set-cookie') ?? '').split(';')[0];
    }
  }`;
s = s.slice(0, m9UpEnd) + m9Insert + s.slice(m9UpEnd);
// M9 的数据 fetch 带 cookie2（24600 段之后的 fetch）
const m9SegmentStart = s.indexOf('assert.equal(up, true', m9Idx);
const m9Segment = s.slice(m9SegmentStart);
const m9Fixed = m9Segment
  .split("await (await fetch(`http://127.0.0.1:${port}/api/conflicts`)).json()").join("await (await fetch(`http://127.0.0.1:${port}/api/conflicts`, { headers: sessionCookie2 ? { Cookie: sessionCookie2 } : {} })).json()")
  .split("await (await fetch(`http://127.0.0.1:${port}/api/conflicts/review`, { method: 'POST' })).json()").join("await (await fetch(`http://127.0.0.1:${port}/api/conflicts/review`, { method: 'POST', headers: sessionCookie2 ? { Cookie: sessionCookie2 } : {} })).json()");
s = s.slice(0, m9SegmentStart) + m9Fixed;
fs.writeFileSync('tests/remote-gate.test.mjs', s);
console.log('remote-gate 全部会话适配完成');
