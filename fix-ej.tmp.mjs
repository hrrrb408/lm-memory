import fs from 'node:fs';
let s = fs.readFileSync('server/extract-jobs-e2e.mjs', 'utf8');
// S2 契约精确化（v0.19.9 已验证修法移植）：跨端口/同源无会话读数据端点=401；探测走 /api/version 免鉴权；ACAO 不回显；同源带会话放行
const old1 = `    t("跨端口本机只读放行（DSH 面板跨端口探测恢复）", crossPortRead.status === 200, \`status=\${crossPortRead.status}\`);
    t("跨端口本机读回显 ACAO（浏览器 JS 可读 body）", crossPortRead.headers.get("access-control-allow-origin") === "http://localhost:1", \`acao=\${crossPortRead.headers.get("access-control-allow-origin")}\`);`;
const new1 = `    t("跨端口本机只读无会话被拒（S2 会话层收紧——数据不泄给无凭证跨端口页面）", crossPortRead.status === 401, \`status=\${crossPortRead.status}\`);
    t("跨端口本机读 401 无 ACAO（无凭证请求不获得 CORS 放行信号）", crossPortRead.status === 401 && !crossPortRead.headers.get("access-control-allow-origin"), \`status=\${crossPortRead.status} acao=\${crossPortRead.headers.get("access-control-allow-origin")}\`);`;
if (!s.includes(old1)) { console.error('old1 miss'); process.exit(1); }
s = s.replace(old1, new1);
const old2 = `    const dshRead = await fetch(\`http://127.0.0.1:\${port}/api/memories\`, { headers: { Origin: \`http://127.0.0.1:60712\` } }); // DSH 面板真实场景（宿主 GUI 端口，端口会话间会变）
    t("DSH 设置面板跨端口探测放行", dshRead.status === 200 && dshRead.headers.get("access-control-allow-origin") === "http://127.0.0.1:60712", \`status=\${dshRead.status} acao=\${dshRead.headers.get("access-control-allow-origin")}\`);`;
const new2 = `    const dshRead = await fetch(\`http://127.0.0.1:\${port}/api/version\`, { headers: { Origin: \`http://127.0.0.1:60712\` } }); // S2 精确化：DSH 设置面板探测真实走 /api/version（免鉴权——产品链路不破坏；数据端点需会话）
    const dshBody = await dshRead.json();
    t("DSH 设置面板跨端口探测放行（/api/version 免鉴权；实例指纹在场、会话凭证不在场）", dshRead.status === 200 && !JSON.stringify(dshBody).includes(viewerSession), \`status=\${dshRead.status}\`);`;
if (!s.includes(old2)) { console.error('old2 miss'); process.exit(1); }
s = s.replace(old2, new2);
const old3 = `    const good = await fetch(\`http://127.0.0.1:\${port}/api/memories\`, { headers: { Origin: \`http://127.0.0.1:\${port}\` } });
    t("同源 Origin（host:port 全等）放行", good.status === 200, \`status=\${good.status}\`);`;
const new3 = `    const good = await fetch(\`http://127.0.0.1:\${port}/api/memories\`, { headers: { Origin: \`http://127.0.0.1:\${port}\` } });
    t("同源 Origin 无会话被拒（S2——同源管理页经 Set-Cookie 建立会话后放行）", good.status === 401, \`status=\${good.status}\`);
    const sessionBoot = await fetch(\`http://127.0.0.1:\${port}/?s=\${viewerSession}\`, { redirect: "manual" });
    const sessionCookie = (sessionBoot.headers.get("set-cookie") ?? "").split(";")[0];
    const goodWithSession = await fetch(\`http://127.0.0.1:\${port}/api/memories\`, { headers: { Origin: \`http://127.0.0.1:\${port}\`, Cookie: sessionCookie } });
    t("同源 Origin 带有效会话放行（管理页真实形态）", goodWithSession.status === 200, \`status=\${goodWithSession.status}\`);`;
if (!s.includes(old3)) { console.error('old3 miss'); process.exit(1); }
s = s.replace(old3, new3);
// viewerSession 获取（viewer 启动后凭证文件）
const vchMarker = `    const vch = spawn(process.execPath, [viewerPath, String(port)],`;
const vchIdx = s.indexOf(vchMarker);
if (vchIdx < 0) { console.error('vch miss'); process.exit(1); }
const insert = `
    await new Promise((r) => setTimeout(r, 400));
    const viewerSession = (() => { try { return JSON.parse(fs.readFileSync(path.join(MEM_DIR, ".viewer-session"), "utf8")).token; } catch { return null; } })();`;
s = s.slice(0, vchIdx + vchMarker.length) + insert + s.slice(vchIdx + vchMarker.length);
fs.writeFileSync('server/extract-jobs-e2e.mjs', s);
console.log('S2 契约断言段移植完成');
