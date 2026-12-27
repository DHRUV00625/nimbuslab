const { API_BASE_URL } = window.NIMBUSLAB_CONFIG;

const TOKEN_KEY = 'nimbuslab_token';
const USER_KEY = 'nimbuslab_user';
const REFRESH_INTERVAL_MS = 10000;
const SLOW_REQUEST_MS = 2500;

let authToken = localStorage.getItem(TOKEN_KEY) || null;
let currentUser = JSON.parse(localStorage.getItem(USER_KEY) || 'null');
let activeTab = 'dashboard';
let refreshTimerId = null;
let isRefreshing = false;
let inFlightSlowRequests = 0;
let hasLoadedOnce = false;

const els = {
  topbar: document.getElementById('topbar'),
  wakingBanner: document.getElementById('waking-banner'),
  alertBanner: document.getElementById('alert-banner'),
  alertMessage: document.getElementById('alert-message'),
  alertClose: document.getElementById('alert-close'),
  toastContainer: document.getElementById('toast-container'),
  userBar: document.getElementById('user-bar'),
  userBadge: document.getElementById('user-badge'),
  policyBadge: document.getElementById('policy-badge'),
  refreshBtn: document.getElementById('refresh-btn'),
  logoutBtn: document.getElementById('logout-btn'),
  loginView: document.getElementById('login-view'),
  loginCanvas: document.getElementById('login-canvas'),
  loginForm: document.getElementById('login-form'),
  loginUsername: document.getElementById('login-username'),
  loginPassword: document.getElementById('login-password'),
  consoleView: document.getElementById('console-view'),
  dashboardSummary: document.getElementById('dashboard-summary'),
  adminPolicyCard: document.getElementById('admin-policy-card'),
  policySelect: document.getElementById('policy-select'),
  policySaveBtn: document.getElementById('policy-save-btn'),
  consolidateBtn: document.getElementById('consolidate-btn'),
  consolidationResult: document.getElementById('consolidation-result'),
  adminHeatmapCard: document.getElementById('admin-heatmap-card'),
  heatmapWrap: document.getElementById('heatmap-wrap'),
  hostsGrid: document.getElementById('hosts-grid'),
  lastUpdated: document.getElementById('last-updated'),
  createVmForm: document.getElementById('create-vm-form'),
  vmName: document.getElementById('vm-name'),
  vmVcpu: document.getElementById('vm-vcpu'),
  vmRam: document.getElementById('vm-ram'),
  vmOs: document.getElementById('vm-os'),
  vmsContainer: document.getElementById('vms-container'),
  adminBillSelector: document.getElementById('admin-bill-selector'),
  billTenantSelect: document.getElementById('bill-tenant-select'),
  billSummary: document.getElementById('bill-summary'),
  billTableWrap: document.getElementById('bill-table-wrap'),
  eventsTableWrap: document.getElementById('events-table-wrap'),
};

/**
 * Escapes HTML special characters in any user- or server-provided string
 * before interpolating into HTML templates to prevent XSS.
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message) {
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  els.toastContainer.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 3500);
}

function showAlert(message, type = 'error') {
  if (type === 'success') {
    showToast(message);
    return;
  }
  els.alertMessage.textContent = message;
  els.alertBanner.classList.remove('hidden');
}

function hideAlert() {
  els.alertBanner.classList.add('hidden');
}

/**
 * Fetch wrapper that attaches the JWT, shows the waking-up banner on slow
 * first requests (> 2.5s), and extracts clear server error messages.
 */
async function apiFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }

  let markedSlow = false;
  const slowTimer = setTimeout(() => {
    markedSlow = true;
    inFlightSlowRequests += 1;
    els.wakingBanner.classList.remove('hidden');
  }, SLOW_REQUEST_MS);

  try {
    const res = await fetch(`${API_BASE_URL}${path}`, { ...options, headers });
    const data = await res.json().catch(() => ({}));

    if (res.status === 401 && authToken) {
      logout();
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }

    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }

    return data;
  } finally {
    clearTimeout(slowTimer);
    if (markedSlow) {
      inFlightSlowRequests = Math.max(0, inFlightSlowRequests - 1);
      if (inFlightSlowRequests === 0) {
        els.wakingBanner.classList.add('hidden');
      }
    }
  }
}

function saveSession(token, user) {
  authToken = token;
  currentUser = user;
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

function logout() {
  authToken = null;
  currentUser = null;
  hasLoadedOnce = false;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  if (refreshTimerId) {
    clearInterval(refreshTimerId);
    refreshTimerId = null;
  }
  renderAuthState();
}

function renderSkeletons() {
  els.dashboardSummary.innerHTML = Array(4)
    .fill('<div class="skeleton skeleton-stat"></div>')
    .join('');
  els.hostsGrid.innerHTML = Array(4)
    .fill('<div class="skeleton skeleton-host"></div>')
    .join('');
  els.vmsContainer.innerHTML = Array(3)
    .fill('<div class="skeleton skeleton-row"></div>')
    .join('');
}

function renderAuthState() {
  const loggedIn = Boolean(authToken && currentUser);
  els.loginView.classList.toggle('hidden', loggedIn);
  els.topbar.classList.toggle('hidden', !loggedIn);
  els.consoleView.classList.toggle('hidden', !loggedIn);
  els.userBar.classList.toggle('hidden', !loggedIn);

  if (!loggedIn) return;

  const isAdmin = currentUser.role === 'admin';
  els.userBadge.textContent = `${currentUser.username} · ${currentUser.role}`;
  els.adminPolicyCard.classList.toggle('hidden', !isAdmin);
  els.adminHeatmapCard.classList.toggle('hidden', !isAdmin);
  els.adminBillSelector.classList.toggle('hidden', !isAdmin);

  if (!hasLoadedOnce) {
    renderSkeletons();
  }

  loadAllData();
  if (!refreshTimerId) {
    refreshTimerId = setInterval(() => {
      if (authToken) loadAllData();
    }, REFRESH_INTERVAL_MS);
  }
}

function renderSummary(hosts, vms) {
  const totalVcpuCap = hosts.reduce((sum, h) => sum + (h.vcpuCapacity || 0), 0);
  const usedVcpu = hosts.reduce((sum, h) => sum + (h.usedVcpu || 0), 0);
  const totalRamCap = hosts.reduce((sum, h) => sum + (h.ramCapacityGb || 0), 0);
  const usedRam = hosts.reduce((sum, h) => sum + (h.usedRamGb || 0), 0);
  const activeHosts = hosts.filter((h) => (h.powerState || 'ON') === 'ON').length;
  const runningVms = vms.filter((v) => v.status === 'Running').length;

  const anim = hasLoadedOnce ? '' : 'stagger-in';

  els.dashboardSummary.innerHTML = `
    <div class="stat-box ${anim}" style="--stagger: 0">
      <div class="stat-label">Cluster vCPU</div>
      <div class="stat-value">${escapeHtml(usedVcpu)} / ${escapeHtml(totalVcpuCap)}</div>
    </div>
    <div class="stat-box ${anim}" style="--stagger: 1">
      <div class="stat-label">Cluster RAM</div>
      <div class="stat-value">${escapeHtml(usedRam)} / ${escapeHtml(totalRamCap)} GB</div>
    </div>
    <div class="stat-box ${anim}" style="--stagger: 2">
      <div class="stat-label">Running VMs</div>
      <div class="stat-value">${escapeHtml(runningVms)}</div>
    </div>
    <div class="stat-box ${anim}" style="--stagger: 3">
      <div class="stat-label">Active Hosts</div>
      <div class="stat-value">${escapeHtml(activeHosts)} / ${escapeHtml(hosts.length)}</div>
    </div>
  `;
}

function renderHosts(hosts) {
  const anim = hasLoadedOnce ? '' : 'stagger-in';

  const html = hosts
    .map((h, idx) => {
      const vcpuPct = h.vcpuCapacity ? Math.round((h.usedVcpu / h.vcpuCapacity) * 100) : 0;
      const ramPct = h.ramCapacityGb ? Math.round((h.usedRamGb / h.ramCapacityGb) * 100) : 0;

      const vmListHtml =
        h.vms && h.vms.length > 0
          ? `<div class="host-chips">${h.vms
              .map(
                (vm) => `
              <span class="host-chip">
                <span>${escapeHtml(vm.name)}</span>
                <span class="muted">${escapeHtml(vm.vcpu)}c/${escapeHtml(vm.ram)}G</span>
              </span>`
              )
              .join('')}</div>`
          : '<div class="muted small">No running VMs</div>';

      return `
        <div class="host-card ${anim}" style="--stagger: ${idx + 2}">
          <div class="host-title">
            <strong>${escapeHtml(h.name)}</strong>
            <div class="host-meta">
              <span class="meta-pill">${escapeHtml(h.powerState || 'ON')}</span>
              <span class="meta-pill">${escapeHtml(h.physicalCores)} cores</span>
            </div>
          </div>
          <div class="meter">
            <div class="meter-label">
              <span>vCPU (${escapeHtml(h.vcpuCapacity)} cap)</span>
              <span>${escapeHtml(h.usedVcpu)} used · ${escapeHtml(h.freeVcpu)} free</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill" style="width: ${vcpuPct}%"></div>
            </div>
          </div>
          <div class="meter">
            <div class="meter-label">
              <span>RAM (${escapeHtml(h.ramCapacityGb)} GB)</span>
              <span>${escapeHtml(h.usedRamGb)} used · ${escapeHtml(h.freeRamGb)} free GB</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill" style="width: ${ramPct}%"></div>
            </div>
          </div>
          <div class="host-vms">
            <div class="muted small">Running VMs (${h.vms ? h.vms.length : 0})</div>
            ${vmListHtml}
          </div>
        </div>
      `;
    })
    .join('');

  els.hostsGrid.innerHTML = html;
}

function renderVmStatus(status) {
  if (status === 'Running') {
    return '<span class="vm-status"><span class="dot-running" aria-hidden="true"></span><span>Running</span></span>';
  }
  if (status === 'Stopped') {
    return '<span class="vm-status"><span class="ring-stopped" aria-hidden="true"></span><span>Stopped</span></span>';
  }
  return `<span class="vm-status status-terminated">${escapeHtml(status)}</span>`;
}

function renderVms(vms, hosts) {
  if (!vms.length) {
    els.vmsContainer.innerHTML = '<p class="muted">No VMs created yet.</p>';
    return;
  }

  const isAdmin = currentUser?.role === 'admin';
  const hostIds = hosts.map((h) => h._id);

  const rows = vms
    .map((vm) => {
      const id = escapeHtml(vm._id);

      let actionsHtml = '';
      if (vm.status === 'Running') {
        actionsHtml += `<button class="btn btn-sm btn-secondary" data-vm-action="stop" data-vm-id="${id}" type="button">Stop</button>`;
        actionsHtml += `<button class="btn btn-sm btn-secondary" data-vm-action="terminate" data-vm-id="${id}" type="button">Terminate</button>`;
        if (isAdmin) {
          const targets = hostIds
            .filter((hid) => hid !== vm.hostId)
            .map((hid) => `<option value="${escapeHtml(hid)}">${escapeHtml(hid)}</option>`)
            .join('');
          actionsHtml += `
            <select class="migrate-select" data-migrate-select="${id}" aria-label="Target host">${targets}</select>
            <button class="btn btn-sm btn-primary" data-vm-action="migrate" data-vm-id="${id}" type="button">Migrate</button>
          `;
        }
      } else if (vm.status === 'Stopped') {
        actionsHtml += `<button class="btn btn-sm btn-primary" data-vm-action="start" data-vm-id="${id}" type="button">Start</button>`;
        actionsHtml += `<button class="btn btn-sm btn-secondary" data-vm-action="terminate" data-vm-id="${id}" type="button">Terminate</button>`;
      } else {
        actionsHtml = '<span class="muted small">None</span>';
      }

      return `
        <tr>
          <td><strong>${escapeHtml(vm.name)}</strong></td>
          ${isAdmin ? `<td>${escapeHtml(vm.tenantId)}</td>` : ''}
          <td>${escapeHtml(vm.osImage)}</td>
          <td>${escapeHtml(vm.vcpu)} vCPU / ${escapeHtml(vm.ram)} GB</td>
          <td>${escapeHtml(vm.hostId)}</td>
          <td>${renderVmStatus(vm.status)}</td>
          <td class="actions-cell">${actionsHtml}</td>
        </tr>
      `;
    })
    .join('');

  els.vmsContainer.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Name</th>
          ${isAdmin ? '<th>Tenant</th>' : ''}
          <th>OS Image</th>
          <th>Size</th>
          <th>Host</th>
          <th>Status</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function renderBill(bill) {
  els.billSummary.innerHTML = `
    <div class="stat-box">
      <div class="stat-label">Tenant</div>
      <div class="stat-value">${escapeHtml(bill.tenantId)}</div>
    </div>
    <div class="stat-box">
      <div class="stat-label">Total vCPU-Hours</div>
      <div class="stat-value">${escapeHtml(bill.totalVcpuHours)}</div>
    </div>
    <div class="stat-box">
      <div class="stat-label">Total RAM GB-Hours</div>
      <div class="stat-value">${escapeHtml(bill.totalRamGbHours)}</div>
    </div>
    <div class="stat-box bill-hero-box">
      <div class="stat-label">Total Bill</div>
      <div class="stat-value bill-hero-value">₹${Number(bill.totalCost || 0).toFixed(2)}</div>
    </div>
  `;

  if (!bill.vms || bill.vms.length === 0) {
    els.billTableWrap.innerHTML = '<p class="muted">No billable VM usage recorded yet.</p>';
    return;
  }

  const rows = bill.vms
    .map(
      (item) => `
      <tr>
        <td><strong>${escapeHtml(item.vmName)}</strong></td>
        <td>${escapeHtml(item.periodsCount)}</td>
        <td>${escapeHtml(item.runningHours)} hrs</td>
        <td>${escapeHtml(item.vcpuHours)}</td>
        <td>${escapeHtml(item.ramGbHours)}</td>
        <td><strong>₹${Number(item.cost || 0).toFixed(2)}</strong></td>
      </tr>
    `
    )
    .join('');

  els.billTableWrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>VM</th>
          <th>Running Periods</th>
          <th>Running Hours</th>
          <th>vCPU-Hours</th>
          <th>RAM GB-Hours</th>
          <th>Cost</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function renderEvents(events) {
  if (!events.length) {
    els.eventsTableWrap.innerHTML = '<p class="muted">No lifecycle events recorded yet.</p>';
    return;
  }

  const rows = events
    .map(
      (ev) => `
      <tr>
        <td>${escapeHtml(new Date(ev.timestamp).toLocaleString())}</td>
        <td><span class="meta-pill meta-pill-bright">${escapeHtml(ev.action)}</span></td>
        <td>${escapeHtml(ev.tenantId)}</td>
        <td><code>${escapeHtml(ev.vmId)}</code></td>
        <td>${escapeHtml(ev.vcpu)} vCPU / ${escapeHtml(ev.ram)} GB</td>
        <td>${escapeHtml(ev.fromHost || '—')} → ${escapeHtml(ev.toHost || '—')}</td>
      </tr>
    `
    )
    .join('');

  els.eventsTableWrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Time</th>
          <th>Action</th>
          <th>Tenant</th>
          <th>VM ID</th>
          <th>Resources</th>
          <th>Host Transition</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function heatClass(pct) {
  if (pct <= 0) return 'heat-0';
  if (pct < 50) return 'heat-low';
  if (pct < 80) return 'heat-med';
  return 'heat-high';
}

function renderHeatmap(heatmap) {
  if (!heatmap || !heatmap.buckets || !heatmap.hosts) return;

  const headers = heatmap.buckets
    .map((b) => `<th>${escapeHtml(b.label)}</th>`)
    .join('');

  const rows = heatmap.hosts
    .map((host) => {
      const cells = host.cells
        .map(
          (c) => `
          <td>
            <div class="heat-cell ${heatClass(c.maxPct)}" title="CPU: ${escapeHtml(c.cpuPct)}% | RAM: ${escapeHtml(c.ramPct)}%">
              ${escapeHtml(c.maxPct)}%
              <div class="muted small">C:${escapeHtml(c.cpuPct)} R:${escapeHtml(c.ramPct)}</div>
            </div>
          </td>`
        )
        .join('');
      return `<tr><td><strong>${escapeHtml(host.hostName)}</strong></td>${cells}</tr>`;
    })
    .join('');

  els.heatmapWrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Host</th>
          ${headers}
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function populateOsOptions(osImages) {
  if (!osImages || els.vmOs.options.length > 0) return;
  els.vmOs.innerHTML = osImages
    .map(
      (img) =>
        `<option value="${escapeHtml(img.id)}">${escapeHtml(img.label)}</option>`
    )
    .join('');
}

async function loadAllData() {
  if (!authToken || isRefreshing) return;
  isRefreshing = true;

  try {
    const billTenant =
      currentUser.role === 'admin'
        ? els.billTenantSelect.value
        : currentUser.tenantId;

    const isAdmin = currentUser.role === 'admin';
    const requests = [
      apiFetch('/api/settings'),
      apiFetch('/api/hosts'),
      apiFetch('/api/vms'),
      apiFetch('/api/events'),
      apiFetch(`/api/tenants/${encodeURIComponent(billTenant)}/bill`),
    ];
    if (isAdmin) {
      requests.push(apiFetch('/api/admin/heatmap'));
    }

    const [settings, hostsRes, vmsRes, eventsRes, billRes, heatmapRes] =
      await Promise.all(requests);

    els.policyBadge.textContent = `Policy: ${settings.placementPolicy}`;
    els.policySelect.value = settings.placementPolicy;
    populateOsOptions(settings.osImages);

    const hosts = hostsRes.hosts || [];
    const vms = vmsRes.vms || [];

    renderSummary(hosts, vms);
    renderHosts(hosts);
    renderVms(vms, hosts);
    renderEvents(eventsRes.events || []);
    renderBill(billRes);
    if (isAdmin && heatmapRes) {
      renderHeatmap(heatmapRes);
    }

    hasLoadedOnce = true;
    els.lastUpdated.textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    showAlert(err.message, 'error');
  } finally {
    isRefreshing = false;
  }
}

/**
 * Subtle monochrome constellation background for the login screen.
 * Respects prefers-reduced-motion.
 */
function initLoginCanvas() {
  const canvas = els.loginCanvas;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const dots = [];
  const DOT_COUNT = 36;
  const MAX_DIST = 130;

  function resize() {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  }

  resize();
  window.addEventListener('resize', resize);

  for (let i = 0; i < DOT_COUNT; i += 1) {
    dots.push({
      x: Math.random() * canvas.width,
      y: Math.random() * canvas.height,
      vx: (Math.random() - 0.5) * 0.28,
      vy: (Math.random() - 0.5) * 0.28,
      r: 1.2 + Math.random() * 1.1,
    });
  }

  function draw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    for (let i = 0; i < dots.length; i += 1) {
      const d = dots[i];
      if (!prefersReduced) {
        d.x += d.vx;
        d.y += d.vy;
        if (d.x < 0 || d.x > canvas.width) d.vx *= -1;
        if (d.y < 0 || d.y > canvas.height) d.vy *= -1;
      }

      ctx.beginPath();
      ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.fill();

      for (let j = i + 1; j < dots.length; j += 1) {
        const d2 = dots[j];
        const dx = d.x - d2.x;
        const dy = d.y - d2.y;
        const dist = Math.hypot(dx, dy);
        if (dist < MAX_DIST) {
          const alpha = (1 - dist / MAX_DIST) * 0.14;
          ctx.beginPath();
          ctx.moveTo(d.x, d.y);
          ctx.lineTo(d2.x, d2.y);
          ctx.strokeStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
    }

    if (!prefersReduced) {
      requestAnimationFrame(draw);
    }
  }

  draw();
}

// Event Listeners
els.alertClose.addEventListener('click', hideAlert);
els.logoutBtn.addEventListener('click', logout);
els.refreshBtn.addEventListener('click', loadAllData);
els.billTenantSelect.addEventListener('change', loadAllData);

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('hidden', panel.id !== `tab-${activeTab}`);
    });
  });
});

els.loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  hideAlert();
  try {
    const data = await apiFetch('/api/login', {
      method: 'POST',
      body: JSON.stringify({
        username: els.loginUsername.value.trim(),
        password: els.loginPassword.value,
      }),
    });
    saveSession(data.token, data.user);
    els.loginForm.reset();
    renderAuthState();
  } catch (err) {
    showAlert(err.message, 'error');
  }
});

els.policySaveBtn.addEventListener('click', async () => {
  hideAlert();
  try {
    const placementPolicy = els.policySelect.value;
    await apiFetch('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ placementPolicy }),
    });
    showAlert(`Placement policy updated to ${placementPolicy}`, 'success');
    await loadAllData();
  } catch (err) {
    showAlert(err.message, 'error');
  }
});

els.consolidateBtn.addEventListener('click', async () => {
  hideAlert();
  try {
    const res = await apiFetch('/api/admin/consolidate', { method: 'POST' });
    const offList = res.poweredOffHosts.length
      ? res.poweredOffHosts.map(escapeHtml).join(', ')
      : 'none';
    els.consolidationResult.innerHTML = `
      <strong>Consolidation complete:</strong>
      ${escapeHtml(res.migrationsCount)} migration(s) performed ·
      Powered off hosts: <code>${offList}</code> ·
      Energy saved: <strong>${escapeHtml(res.wattsSaved)} W</strong> (${escapeHtml(res.kwhPerDaySaved)} kWh/day)
      <span class="muted">(${escapeHtml(res.assumptionNote)})</span>
    `;
    els.consolidationResult.classList.remove('hidden');
    showAlert(`Consolidated cluster (${res.migrationsCount} migrations)`, 'success');
    await loadAllData();
  } catch (err) {
    showAlert(err.message, 'error');
  }
});

els.createVmForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  hideAlert();
  try {
    const payload = {
      name: els.vmName.value.trim(),
      vcpu: Number(els.vmVcpu.value),
      ram: Number(els.vmRam.value),
      osImage: els.vmOs.value,
    };
    const data = await apiFetch('/api/vms', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    els.vmName.value = '';
    showAlert(`VM "${data.vm.name}" created on ${data.vm.hostId}`, 'success');
    await loadAllData();
  } catch (err) {
    showAlert(err.message, 'error');
  }
});

els.vmsContainer.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-vm-action]');
  if (!btn) return;

  hideAlert();
  const action = btn.dataset.vmAction;
  const vmId = btn.dataset.vmId;
  const body = { action };

  if (action === 'migrate') {
    const select = els.vmsContainer.querySelector(`[data-migrate-select="${CSS.escape(vmId)}"]`);
    body.targetHostId = select ? select.value : '';
  }

  try {
    const data = await apiFetch(`/api/vms/${encodeURIComponent(vmId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    const extra = data.migrated ? ` (auto-migrated to ${data.vm.hostId})` : '';
    showAlert(`VM "${data.vm.name}" ${action} succeeded${extra}`, 'success');
    await loadAllData();
  } catch (err) {
    showAlert(err.message, 'error');
  }
});

// Initialize on load
initLoginCanvas();
renderAuthState();
