export function renderStatusHtml(version: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20512%20512%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22a%22%20x1%3D%2256%22%20y1%3D%2256%22%20x2%3D%22456%22%20y2%3D%22456%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%231E1B4B%22%2F%3E%3Cstop%20offset%3D%22.55%22%20stop-color%3D%22%230F172A%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%230C4A6E%22%2F%3E%3C%2FlinearGradient%3E%3ClinearGradient%20id%3D%22b%22%20x1%3D%22120%22%20y1%3D%22120%22%20x2%3D%22340%22%20y2%3D%22390%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%23FFFFFF%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23E0F2FE%22%2F%3E%3C%2FlinearGradient%3E%3ClinearGradient%20id%3D%22c%22%20x1%3D%22230%22%20y1%3D%22148%22%20x2%3D%22424%22%20y2%3D%22296%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%23FBBF24%22%2F%3E%3Cstop%20offset%3D%22.55%22%20stop-color%3D%22%23F97316%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23EA580C%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20x%3D%2244%22%20y%3D%2244%22%20width%3D%22424%22%20height%3D%22424%22%20rx%3D%22108%22%20fill%3D%22url(%23a)%22%2F%3E%3Crect%20x%3D%2248%22%20y%3D%2248%22%20width%3D%22416%22%20height%3D%22416%22%20rx%3D%22104%22%20stroke%3D%22%2338BDF8%22%20stroke-opacity%3D%22.22%22%20stroke-width%3D%224%22%2F%3E%3Cpath%20d%3D%22M232%20192L404%20198C394%20258%20344%20298%20278%20292C244%20289%20222%20266%20218%20232Z%22%20fill%3D%22url(%23c)%22%2F%3E%3Cpath%20d%3D%22M226%20152C278%20152%20356%20168%20408%20186C414%20188%20415%20196%20408%20202C405%20205%20399%20204%20396%20198L228%20194Z%22%20fill%3D%22%23FDE047%22%2F%3E%3Cpath%20d%3D%22M206%20136C232%20136%20248%20152%20248%20176C248%20198%20236%20218%20232%20238C228%20260%20250%20288%20268%20312C288%20338%20282%20376%20250%20394C212%20414%20148%20408%20114%20374C102%20362%2096%20348%2094%20338C110%20338%20126%20328%20134%20312C128%20272%20140%20226%20160%20192C166%20180%20166%20170%20160%20162L148%20154C166%20148%20180%20136%20206%20136Z%22%20fill%3D%22url(%23b)%22%2F%3E%3Cpath%20d%3D%22M220%20296C186%20298%20152%20318%20130%20348C166%20346%20204%20332%20232%20312Z%22%20fill%3D%22%2338BDF8%22%20opacity%3D%22.85%22%2F%3E%3Ccircle%20cx%3D%22212%22%20cy%3D%22172%22%20r%3D%229.5%22%20fill%3D%22%230F172A%22%2F%3E%3Ccircle%20cx%3D%22215%22%20cy%3D%22169%22%20r%3D%223%22%20fill%3D%22%23FFFFFF%22%2F%3E%3Ccircle%20cx%3D%22298%22%20cy%3D%22126%22%20r%3D%2210%22%20fill%3D%22%2338BDF8%22%2F%3E%3Ccircle%20cx%3D%22338%22%20cy%3D%22136%22%20r%3D%228%22%20fill%3D%22%23818CF8%22%2F%3E%3Ccircle%20cx%3D%22372%22%20cy%3D%22150%22%20r%3D%226.5%22%20fill%3D%22%2334D399%22%2F%3E%3C%2Fsvg%3E" />
  <title>Super Agent Node</title>
  <style>
    :root {
      --bg: #0b0c0f; --panel: #12141a; --elev: #171a22;
      --border: #252934; --border2: #353b4a;
      --text: #eef0f4; --muted: #8b92a3; --sub: #b4bac8;
      --ok: #22c55e; --warn: #f59e0b; --accent: #f3f4f6; --accent-fg: #0b0c0f;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 13.5px; line-height: 1.5; padding: 28px 20px 56px; }
    .wrap { max-width: 820px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    .head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .title { display: flex; align-items: center; gap: 10px; font-size: 17px; font-weight: 600; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 3px rgba(34,197,94,.2); }
    .dot.warn { background: var(--warn); box-shadow: 0 0 0 3px rgba(245,158,11,.2); }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
    .card-h { padding: 12px 16px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; font-weight: 600; font-size: 13px; }
    .card-b { padding: 15px 16px; display: flex; flex-direction: column; gap: 12px; }
    .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .grid2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .grid4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
    .kv { background: var(--elev); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
    .kv-k { font-size: 11px; color: var(--muted); }
    .kv-v { font-size: 14px; font-weight: 600; margin-top: 3px; font-family: var(--mono); }
    label { font-size: 11.5px; color: var(--muted); display: block; margin-bottom: 5px; }
    input { width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 7px 10px; font-size: 12.5px; font-family: var(--mono); outline: none; }
    input:focus { border-color: var(--border2); }
    button { cursor: pointer; border: 1px solid var(--border); background: var(--elev); color: var(--text); border-radius: 6px; padding: 6px 11px; font-size: 12px; font-weight: 500; white-space: nowrap; }
    button:hover { border-color: var(--border2); }
    button.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
    .chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 99px; border: 1px solid var(--border); background: var(--elev); font-family: var(--mono); font-size: 11px; color: var(--sub); }
    .addr-list { display: flex; flex-direction: column; gap: 6px; }
    .addr-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 7px 10px; font-family: var(--mono); font-size: 12px; }
    .logs { background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px; font-family: var(--mono); font-size: 11.5px; color: var(--sub); max-height: 220px; overflow-y: auto; white-space: pre-wrap; word-break: break-all; }
    .toast { position: fixed; bottom: 20px; right: 20px; background: var(--accent); color: var(--accent-fg); padding: 7px 13px; border-radius: 6px; font-size: 12px; font-weight: 500; display: none; }
    @media (max-width: 640px) { .grid2, .grid4 { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="head">
      <div class="title">
        <span class="dot" id="connDot"></span>
        <span id="nodeTitle">Super Agent Node</span>
        <span class="chip" title="Node Daemon 版本">v${version}</span>
        <span class="chip" id="runtimeBadge">loading</span>
      </div>
      <span class="chip" id="connText">等待主控端接入</span>
    </div>

    <div class="card">
      <div class="card-h">
        <span>主控端接入信息（复制到主控机「资源 · Nodes → + 添加远程节点」）</span>
      </div>
      <div class="card-b">
        <div>
          <label>节点地址（局域网 / 服务器 IP:端口）</label>
          <div class="addr-list" id="addrList"></div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-h">
        <span>节点基础配置</span>
        <button class="primary" onclick="saveConfig()">保存配置</button>
      </div>
      <div class="card-b">
        <div>
          <label>节点名称</label>
          <input id="nameInput" />
        </div>
        <div>
          <label>已探测引擎适配器</label>
          <div class="row" id="harnessChips"></div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-h"><span>实时硬件资源</span><span class="chip" id="osLabel">-</span></div>
      <div class="card-b">
        <div class="grid4">
          <div class="kv"><div class="kv-k">CPU</div><div class="kv-v" id="cpuVal">-</div></div>
          <div class="kv"><div class="kv-k">内存可用</div><div class="kv-v" id="ramVal">-</div></div>
          <div class="kv"><div class="kv-k">磁盘可用</div><div class="kv-v" id="diskVal">-</div></div>
          <div class="kv"><div class="kv-k">GPU / 显存</div><div class="kv-v" id="gpuVal">无 GPU</div></div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-h"><span>运行日志</span><span class="chip" id="taskCount">0 个运行中任务</span></div>
      <div class="card-b"><div class="logs" id="logBox">正在加载...</div></div>
    </div>
  </div>
  <div class="toast" id="toast"></div>

  <script>
    let dirty = false;

    function showToast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.style.display = 'block';
      clearTimeout(el._t);
      el._t = setTimeout(() => { el.style.display = 'none'; }, 1800);
    }

    function copyText(text, label) {
      navigator.clipboard?.writeText(text).then(() => showToast(label || '已复制')).catch(() => {
        const ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); ta.remove();
        showToast(label || '已复制');
      });
    }

    async function loadStatus() {
      const res = await fetch('/local/status');
      const d = await res.json();
      document.getElementById('nodeTitle').textContent = d.name;
      document.getElementById('runtimeBadge').textContent = d.specs.runtime === 'docker' ? 'Linux Docker' : d.specs.os;
      const connected = d.connectedClients > 0;
      document.getElementById('connDot').className = connected ? 'dot' : 'dot warn';
      document.getElementById('connText').textContent = connected ? ('已连接主控端 (' + d.connectedClients + ')') : '等待主控端接入';
      document.getElementById('osLabel').textContent = d.specs.os + ' · ' + d.specs.cpuLabel;
      document.getElementById('cpuVal').textContent = d.metrics.cpuPct + '%';
      document.getElementById('ramVal').textContent = d.metrics.ramFreeGb + '/' + d.specs.ramTotalGb + ' GB';
      document.getElementById('diskVal').textContent = d.metrics.diskFreeGb + ' GB';
      document.getElementById('gpuVal').textContent = d.metrics.gpu
        ? (d.metrics.gpu.utilPct + '% · ' + (d.metrics.gpu.vramTotalGb - d.metrics.gpu.vramUsedGb).toFixed(1) + '/' + d.metrics.gpu.vramTotalGb + 'G')
        : '无 GPU';
      document.getElementById('taskCount').textContent = d.activeTasks + ' 个运行中任务';
      document.getElementById('logBox').textContent = (d.logs || []).join('\\n') || '暂无日志';

      if (!dirty) {
        document.getElementById('nameInput').value = d.name;
      }

      const addrEl = document.getElementById('addrList');
      const allAddrs = d.addresses || [];
      const primaryAddrs = allAddrs.filter(a => a.primary);
      const otherAddrs = allAddrs.filter(a => !a.primary);
      const renderAddr = (a) =>
        '<div class="addr-item"><div class="row"><span>' + a.url + '</span><span class="chip">' + a.iface + '</span></div><button onclick="copyText(\\'' + a.url + '\\', \\'已复制地址\\')">复制地址</button></div>';
      let addrHtml = (primaryAddrs.length ? primaryAddrs : otherAddrs.slice(0, 1)).map(renderAddr).join('');
      if (otherAddrs.length > 0 && primaryAddrs.length > 0) {
        addrHtml += '<details style="margin-top:4px"><summary style="cursor:pointer;font-size:11.5px;color:var(--muted);user-select:none">其他虚拟 / 本机网卡 (' + otherAddrs.length + ')</summary><div class="addr-list" style="margin-top:6px">' + otherAddrs.map(renderAddr).join('') + '</div></details>';
      }
      addrEl.innerHTML = addrHtml;

      document.getElementById('harnessChips').innerHTML = (d.harnesses || []).map(h =>
        '<span class="chip">' + h + '</span>'
      ).join('') || '<span class="chip">未发现适配器</span>';
    }

    document.getElementById('nameInput').addEventListener('input', () => dirty = true);

    async function saveConfig() {
      const name = document.getElementById('nameInput').value.trim();
      const res = await fetch('/local/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const d = await res.json();
      if (!res.ok) { showToast(d.error || '保存失败'); return; }
      dirty = false;
      showToast('配置已保存');
      loadStatus();
    }

    loadStatus();
    setInterval(loadStatus, 3000);
  </script>
</body>
</html>`;
}
