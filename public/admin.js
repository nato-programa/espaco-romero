const DIAS_NOMES = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
const DIAS_COMPLETOS = [
  "Domingo",
  "Segunda-feira",
  "Terça-feira",
  "Quarta-feira",
  "Quinta-feira",
  "Sexta-feira",
  "Sábado",
];
const MESES_NOMES = [
  "Janeiro",
  "Fevereiro",
  "Março",
  "Abril",
  "Maio",
  "Junho",
  "Julho",
  "Agosto",
  "Setembro",
  "Outubro",
  "Novembro",
  "Dezembro",
];
const STORAGE_KEY = "espaco_romero_admin_pwd";

const state = {
  password: sessionStorage.getItem(STORAGE_KEY) || "",
  activeTab: "tab-agenda",
  modo: "dia", // "dia" | "semana"
  dataRef: "",
  calYear: 0,
  calMonth: 0, // 1..12
  calDaysMap: {},
  hideRevenue: false,
  lastAgendaBundle: null,
  configuracoes: null,
  servicos: [],
  agendamentos: [],
  todosAgendamentos: [],
  todosFiltros: {
    dataInicioBR: "",
    dataFimBR: "",
    servicoId: "",
    status: "todos",
  },
  clientes: [],
  bloqueios: [],
  conversasPausadas: [],
  conversas: [],
  agExtraProcIds: [],
  editingSerieId: null,
  fichaClienteAtual: null,
  recPreviaOk: false,
  finLancamentos: [],
  finPorServico: [],
  finModoPeriodo: "mes",
  finServicoFiltroKey: null,
  finPeriodoLabel: "",
  allClientesCache: [],
};

const elToast = document.getElementById("toast-banner");
const elLoginView = document.getElementById("login-view");
const elAdminApp = document.getElementById("admin-app");
const elBtnLogout = document.getElementById("btn-logout");

function showToast(msg, type = "success") {
  elToast.className = `alert alert-${type}`;
  elToast.textContent = msg;
  elToast.classList.remove("hidden");
  setTimeout(() => {
    elToast.classList.add("hidden");
  }, 4500);
}

function addDaysYMD(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${mm}-${dd}`;
}

function todaySaoPauloYMD() {
  const shifted = new Date(Date.now() - 3 * 3600 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatBRL(centavos) {
  const num = Number(centavos || 0) / 100;
  const formatted = Math.abs(num)
    .toFixed(2)
    .replace(".", ",")
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return num < 0 ? `-R$ ${formatted}` : `R$ ${formatted}`;
}

function formatPhoneBR(raw) {
  const original = String(raw || "").trim();
  if (!original) return "";
  let digits = original.replace(/\D/g, "");
  if (digits.startsWith("55") && (digits.length === 12 || digits.length === 13)) {
    digits = digits.slice(2);
  }
  if (digits.length === 11) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  }
  return original;
}

function whatsappDigits(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 10 || digits.length === 11) return `55${digits}`;
  return digits;
}

function normalizePhoneSearchQuery(q) {
  const trimmed = String(q || "").trim();
  if (!trimmed) return "";
  // Se digitou apenas números e caracteres de máscara telefônica (ex: "(14) 99163-6241"), envia só dígitos
  if (/\d/.test(trimmed) && !/[a-zA-ZÀ-ÿ]/.test(trimmed)) {
    return trimmed.replace(/\D/g, "");
  }
  return trimmed;
}

function normalizeSearchPrefixFront(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function matchesClientPrefixFront(nome, telefone, busca) {
  const raw = String(busca || "").trim();
  if (!raw) return true;
  const normBusca = normalizeSearchPrefixFront(raw);
  if (/[a-z]/.test(normBusca)) {
    return normalizeSearchPrefixFront(nome).startsWith(normBusca);
  }
  const digits = raw.replace(/\D/g, "");
  if (!digits) return false;
  return String(telefone || "").replace(/\D/g, "").includes(digits);
}

function formatDurationHM(totalMinutos) {
  const min = Math.max(0, Math.round(Number(totalMinutos || 0)));
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h}h`;
  return `${h}h${String(m).padStart(2, "0")}`;
}

async function ensureAllClientesCache(force = false) {
  if (!force && state.allClientesCache.length > 0) {
    return state.allClientesCache;
  }
  try {
    const res = await apiFetch("/api/admin/clientes");
    state.allClientesCache = res.clientes || [];
  } catch {
    /* silencioso se ainda não autenticado */
  }
  return state.allClientesCache;
}

function closeAllClientDropdowns() {
  ["clientes-busca-dropdown", "ag-cliente-dropdown", "ag-telefone-dropdown"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.classList.add("hidden");
  });
}

function renderClientAutocompleteDropdown(dropdownEl, rawQuery, onSelect) {
  if (!dropdownEl) return;
  const q = String(rawQuery || "").trim();
  if (!q) {
    dropdownEl.classList.add("hidden");
    dropdownEl.innerHTML = "";
    return;
  }
  const matches = (state.allClientesCache || [])
    .filter((c) => matchesClientPrefixFront(c.nome, c.telefone, q))
    .slice(0, 10);

  if (matches.length === 0) {
    dropdownEl.classList.add("hidden");
    dropdownEl.innerHTML = "";
    return;
  }

  dropdownEl.innerHTML = "";
  for (const c of matches) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "client-ac-item";
    btn.setAttribute("role", "option");

    const nameSpan = document.createElement("span");
    nameSpan.className = "client-ac-name";
    nameSpan.textContent = c.nome;

    const telSpan = document.createElement("span");
    telSpan.className = "client-ac-tel";
    telSpan.textContent = formatPhoneBR(c.telefone);

    btn.appendChild(nameSpan);
    btn.appendChild(telSpan);

    btn.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      onSelect(c);
      dropdownEl.classList.add("hidden");
    });
    btn.addEventListener("click", () => {
      onSelect(c);
      dropdownEl.classList.add("hidden");
    });

    dropdownEl.appendChild(btn);
  }
  dropdownEl.classList.remove("hidden");
}

document.addEventListener("click", (ev) => {
  if (!ev.target.closest(".client-ac-wrap")) {
    closeAllClientDropdowns();
  }
});

function maskDateInputBR(raw) {
  const digits = String(raw || "").replace(/\D/g, "").slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
}

function parseDateBRToYMD(val) {
  const s = String(val || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (!m) return null;
  const dd = Number(m[1]);
  const mm = Number(m[2]);
  const yyyy = Number(m[3]);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  const dt = new Date(Date.UTC(yyyy, mm - 1, dd));
  if (
    dt.getUTCFullYear() !== yyyy ||
    dt.getUTCMonth() !== mm - 1 ||
    dt.getUTCDate() !== dd
  ) {
    return null;
  }
  return `${yyyy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
}

function attachDateBRMask(inputEl) {
  if (!inputEl) return;
  inputEl.addEventListener("input", () => {
    inputEl.value = maskDateInputBR(inputEl.value);
  });
}

[
  "agenda-date",
  "todos-data-inicio",
  "todos-data-fim",
  "bl-data",
  "ag-data",
  "ag-rec-data-fim",
  "cli-edit-nascimento",
  "lanc-data",
].forEach((id) => attachDateBRMask(document.getElementById(id)));

async function apiFetch(path, options = {}) {
  const headers = {
    "Content-Type": "application/json",
    "X-Admin-Password": state.password,
    ...(options.headers || {}),
  };
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    logout();
    throw new Error(data.erro || "Sessão expirada ou senha inválida.");
  }
  if (!res.ok) {
    const err = new Error(data.erro || `Erro HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function logout() {
  state.password = "";
  sessionStorage.removeItem(STORAGE_KEY);
  elAdminApp.classList.add("hidden");
  elBtnLogout.classList.add("hidden");
  elLoginView.classList.remove("hidden");
  document.body.classList.remove("is-logged", "sidebar-open");
}

elBtnLogout.addEventListener("click", logout);

document.getElementById("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pwd = document.getElementById("admin-password").value;
  try {
    const res = await fetch("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ senha: pwd }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.erro || "Senha inválida.");

    state.password = pwd;
    sessionStorage.setItem(STORAGE_KEY, pwd);
    document.getElementById("admin-password").value = "";
    await enterAdmin();
  } catch (err) {
    showToast(err.message, "error");
  }
});

async function enterAdmin() {
  elLoginView.classList.add("hidden");
  elAdminApp.classList.remove("hidden");
  elBtnLogout.classList.remove("hidden");
  document.body.classList.add("is-logged");
  syncSidebarToggleState();

  if (!state.dataRef) {
    state.dataRef = todaySaoPauloYMD();
  }
  document.getElementById("agenda-date").value = formatDateBRFromYMD(state.dataRef);
  document.getElementById("bl-data").value = formatDateBRFromYMD(state.dataRef);

  await refreshAgendaBundle();
}

// Menu lateral: abrir/fechar (desktop: barra estreita/larga; celular: menu que desliza)
const SIDEBAR_PREF_KEY = "espaco_romero_sidebar_fechada";
const mqMobileLayout = window.matchMedia("(max-width: 900px)");
const elSidebarToggle = document.getElementById("btn-sidebar-toggle");
const elTopbarMenu = document.getElementById("btn-topbar-menu");
const elSidebarScrim = document.getElementById("sidebar-scrim");

try {
  if (localStorage.getItem(SIDEBAR_PREF_KEY) === "1") {
    document.body.classList.add("sidebar-collapsed");
  }
} catch {
  /* preferência visual opcional */
}

function syncSidebarToggleState() {
  const body = document.body;
  const aberta = mqMobileLayout.matches
    ? body.classList.contains("sidebar-open")
    : !body.classList.contains("sidebar-collapsed");
  elSidebarToggle.setAttribute("aria-expanded", String(aberta));
  elTopbarMenu.setAttribute("aria-expanded", String(aberta));
}

function closeMobileSidebar() {
  document.body.classList.remove("sidebar-open");
  syncSidebarToggleState();
}

function toggleSidebar() {
  const body = document.body;
  if (mqMobileLayout.matches) {
    body.classList.toggle("sidebar-open");
  } else {
    const fechada = body.classList.toggle("sidebar-collapsed");
    try {
      localStorage.setItem(SIDEBAR_PREF_KEY, fechada ? "1" : "0");
    } catch {
      /* preferência visual opcional */
    }
  }
  syncSidebarToggleState();
}

elSidebarToggle.addEventListener("click", toggleSidebar);
elTopbarMenu.addEventListener("click", toggleSidebar);
elSidebarScrim.addEventListener("click", closeMobileSidebar);
mqMobileLayout.addEventListener("change", () => {
  document.body.classList.remove("sidebar-open");
  syncSidebarToggleState();
});
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && document.body.classList.contains("sidebar-open")) {
    closeMobileSidebar();
  }
});
syncSidebarToggleState();

// Navegação pelas 6 seções do menu lateral
document.querySelectorAll(".side-item[data-tab]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    document.querySelectorAll(".side-item[data-tab]").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
    btn.classList.add("active");
    const tabId = btn.getAttribute("data-tab");
    state.activeTab = tabId;
    document.getElementById(tabId).classList.remove("hidden");

    // No celular o menu fecha sozinho ao escolher uma seção
    if (mqMobileLayout.matches) closeMobileSidebar();
    window.scrollTo({ top: 0 });

    if (tabId === "tab-todos") await loadTodosAgendamentos();
    if (tabId === "tab-clientes") await loadClientes();
    if (tabId === "tab-bloqueios") await loadAllBloqueios();
    if (tabId === "tab-financeiro") await loadFinanceiro();
    if (tabId === "tab-assistente") await loadConversas();
  });
});

async function refreshActiveViews() {
  await refreshAgendaBundle();
  if (state.activeTab === "tab-todos") await loadTodosAgendamentos();
  if (state.activeTab === "tab-clientes") await loadClientes();
  if (state.activeTab === "tab-financeiro") await loadFinanceiro();
  if (state.fichaClienteAtual && !document.getElementById("modal-cliente").classList.contains("hidden")) {
    await openClienteFicha(state.fichaClienteAtual.id);
  }
}

async function refreshAgendaBundle() {
  try {
    const [refY, refM] = state.dataRef.split("-").map(Number);
    if (!state.calYear || !state.calMonth) {
      state.calYear = refY;
      state.calMonth = refM;
    }

    const params = new URLSearchParams({
      data: state.dataRef,
      modo: state.modo,
    });
    const monthParams = new URLSearchParams({
      ano: String(state.calYear),
      mes: String(state.calMonth),
    });

    const [data, monthData] = await Promise.all([
      apiFetch(`/api/admin/agenda?${params.toString()}`),
      apiFetch(`/api/admin/agenda-mes?${monthParams.toString()}`),
    ]);

    state.configuracoes = data.configuracoes;
    state.servicos = data.servicos;
    state.agendamentos = data.agendamentos;
    state.bloqueios = data.bloqueios;
    state.conversasPausadas = data.conversas_pausadas || [];
    state.lastAgendaBundle = data;
    state.calDaysMap = monthData.dias || {};

    renderAiGlobalBar();
    renderPausedClientsAlert();
    renderMonthlyCalendar();
    renderAgenda(data);
    renderConfigForms();
    renderAdminServices();
    populateTodosServiceFilter();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function loadOnlyMonthlyCalendar() {
  try {
    const monthParams = new URLSearchParams({
      ano: String(state.calYear),
      mes: String(state.calMonth),
    });
    const monthData = await apiFetch(`/api/admin/agenda-mes?${monthParams.toString()}`);
    state.calDaysMap = monthData.dias || {};
    renderMonthlyCalendar();
  } catch (err) {
    showToast(err.message, "error");
  }
}

function renderAiGlobalBar() {
  const bar = document.getElementById("ai-global-bar");
  const title = document.getElementById("ai-global-title");
  const desc = document.getElementById("ai-global-desc");
  const btn = document.getElementById("btn-toggle-global-ai");

  const ativa = Boolean(state.configuracoes?.ia_ativa_global);
  if (ativa) {
    bar.className = "ai-status-bar active";
    title.textContent = "Assistente IA ativa no WhatsApp";
    desc.textContent =
      "A assistente está respondendo e agendando automaticamente. Clique ao lado se quiser assumir manualmente.";
    btn.className = "btn btn-warning btn-sm";
    btn.textContent = "Pausar IA Geral";
  } else {
    bar.className = "ai-status-bar paused";
    title.textContent = "Assistente IA PAUSADA (você está no comando)";
    desc.textContent =
      "A IA não está enviando respostas automáticas no WhatsApp até você reativar.";
    btn.className = "btn btn-success btn-sm";
    btn.textContent = "Reativar IA Geral";
  }
}

document.getElementById("btn-toggle-global-ai").addEventListener("click", async () => {
  if (!state.configuracoes) return;
  try {
    const novoValor = !state.configuracoes.ia_ativa_global;
    await apiFetch("/api/admin/configuracoes", {
      method: "PATCH",
      body: JSON.stringify({ ia_ativa_global: novoValor }),
    });
    showToast(novoValor ? "IA reativada!" : "IA pausada para atendimento manual.");
    await refreshAgendaBundle();
  } catch (err) {
    showToast(err.message, "error");
  }
});

function renderPausedClientsAlert() {
  const box = document.getElementById("paused-clients-alert");
  const list = document.getElementById("paused-clients-list");
  list.innerHTML = "";

  // O aviso vive só dentro da seção Assistente WhatsApp; aqui apenas mostramos a lista ou o estado vazio
  if (!state.conversasPausadas || state.conversasPausadas.length === 0) {
    box.classList.add("is-empty");
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.style.padding = "10px 6px";
    empty.textContent = "Nenhum cliente com a IA pausada no momento.";
    list.appendChild(empty);
    return;
  }

  box.classList.remove("is-empty");
  for (const c of state.conversasPausadas) {
    const row = document.createElement("div");
    row.style.display = "flex";
    row.style.justifyContent = "space-between";
    row.style.alignItems = "center";
    row.style.gap = "10px";
    row.style.flexWrap = "wrap";

    const info = document.createElement("div");
    info.style.fontSize = "0.88rem";
    const strong = document.createElement("strong");
    strong.textContent = c.cliente_nome || formatPhoneBR(c.telefone);
    info.appendChild(strong);
    const spanMotivo = document.createElement("span");
    spanMotivo.textContent = ` (${formatPhoneBR(c.telefone)}) — ${c.motivo_pausa || "Aguardando atendimento humano"}`;
    info.appendChild(spanMotivo);

    const actions = document.createElement("div");
    actions.style.display = "flex";
    actions.style.gap = "6px";

    const waLink = document.createElement("a");
    waLink.href = `https://wa.me/${whatsappDigits(c.telefone)}`;
    waLink.target = "_blank";
    waLink.rel = "noopener";
    waLink.className = "btn btn-outline btn-sm";
    waLink.textContent = "Abrir WhatsApp";

    const btnResume = document.createElement("button");
    btnResume.type = "button";
    btnResume.className = "btn btn-success btn-sm";
    btnResume.textContent = "Reativar IA";
    btnResume.addEventListener("click", async () => {
      await toggleClientAi(c.telefone, true);
    });

    actions.appendChild(waLink);
    actions.appendChild(btnResume);

    row.appendChild(info);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

async function toggleClientAi(telefone, iaAtiva) {
  try {
    await apiFetch("/api/admin/conversas", {
      method: "PATCH",
      body: JSON.stringify({ telefone, ia_ativa: iaAtiva }),
    });
    showToast(iaAtiva ? "IA reativada para esta cliente." : "IA pausada para esta cliente.");
    await refreshAgendaBundle();
    await loadConversas();
  } catch (err) {
    showToast(err.message, "error");
  }
}

// Controles da Agenda e Calendário Mensal
function syncCalendarMonthToDateRef() {
  const [y, m] = state.dataRef.split("-").map(Number);
  state.calYear = y;
  state.calMonth = m;
}

document.getElementById("btn-cal-prev").addEventListener("click", () => {
  state.calMonth--;
  if (state.calMonth < 1) {
    state.calMonth = 12;
    state.calYear--;
  }
  loadOnlyMonthlyCalendar();
});

document.getElementById("btn-cal-next").addEventListener("click", () => {
  state.calMonth++;
  if (state.calMonth > 12) {
    state.calMonth = 1;
    state.calYear++;
  }
  loadOnlyMonthlyCalendar();
});

document.getElementById("btn-modo-dia").addEventListener("click", () => {
  state.modo = "dia";
  document.getElementById("btn-modo-dia").className = "cal-seg-btn active";
  document.getElementById("btn-modo-semana").className = "cal-seg-btn";
  refreshAgendaBundle();
});

document.getElementById("btn-modo-semana").addEventListener("click", () => {
  state.modo = "semana";
  document.getElementById("btn-modo-semana").className = "cal-seg-btn active";
  document.getElementById("btn-modo-dia").className = "cal-seg-btn";
  refreshAgendaBundle();
});

document.getElementById("btn-prev-date").addEventListener("click", () => {
  state.dataRef = addDaysYMD(state.dataRef, state.modo === "semana" ? -7 : -1);
  document.getElementById("agenda-date").value = formatDateBRFromYMD(state.dataRef);
  syncCalendarMonthToDateRef();
  refreshAgendaBundle();
});

document.getElementById("btn-next-date").addEventListener("click", () => {
  state.dataRef = addDaysYMD(state.dataRef, state.modo === "semana" ? 7 : 1);
  document.getElementById("agenda-date").value = formatDateBRFromYMD(state.dataRef);
  syncCalendarMonthToDateRef();
  refreshAgendaBundle();
});

document.getElementById("btn-today").addEventListener("click", () => {
  state.dataRef = todaySaoPauloYMD();
  document.getElementById("agenda-date").value = formatDateBRFromYMD(state.dataRef);
  syncCalendarMonthToDateRef();
  refreshAgendaBundle();
});

function applyAgendaDateInput(rawVal) {
  const ymd = parseDateBRToYMD(rawVal);
  if (!ymd) {
    document.getElementById("agenda-date").value = formatDateBRFromYMD(state.dataRef);
    return;
  }
  state.dataRef = ymd;
  document.getElementById("agenda-date").value = formatDateBRFromYMD(ymd);
  syncCalendarMonthToDateRef();
  refreshAgendaBundle();
}

document.getElementById("agenda-date").addEventListener("change", (e) => {
  applyAgendaDateInput(e.target.value);
});

document.getElementById("agenda-date").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    applyAgendaDateInput(e.target.value);
  }
});

document.getElementById("btn-toggle-revenue").addEventListener("click", () => {
  state.hideRevenue = !state.hideRevenue;
  document.getElementById("btn-toggle-revenue").textContent = state.hideRevenue
    ? "Mostrar"
    : "Ocultar";
  if (state.lastAgendaBundle) {
    renderAgendaSummaryKpis(state.lastAgendaBundle);
  }
});

document.getElementById("btn-send-reminders").addEventListener("click", async () => {
  try {
    const res = await apiFetch("/api/cron/lembretes", { method: "POST" });
    showToast(
      `Lembretes para ${res.data_alvo}: ${res.enviados} enviado(s) de ${res.total_pendentes} pendente(s).`
    );
    await refreshAgendaBundle();
  } catch (err) {
    showToast(err.message, "error");
  }
});

function formatDateBRFromYMD(ymd) {
  const [y, m, d] = ymd.split("-");
  return `${d}/${m}/${y}`;
}

function formatLongDayLabelPT(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
  return `${DIAS_COMPLETOS[wd]}, ${d} de ${MESES_NOMES[m - 1].toLowerCase()}`;
}

function renderMonthlyCalendar() {
  const titleEl = document.getElementById("cal-month-label");
  const grid = document.getElementById("calendar-grid");
  if (!titleEl || !grid || !state.calYear || !state.calMonth) return;

  titleEl.textContent = `${MESES_NOMES[state.calMonth - 1]} de ${state.calYear}`;
  grid.innerHTML = "";

  const firstDayDate = new Date(Date.UTC(state.calYear, state.calMonth - 1, 1, 12));
  const startWeekday = firstDayDate.getUTCDay(); // 0=Dom .. 6=Sáb
  const daysInMonth = new Date(Date.UTC(state.calYear, state.calMonth, 0, 12)).getUTCDate();
  const totalCells = Math.ceil((startWeekday + daysInMonth) / 7) * 7;

  const firstCellYMD = addDaysYMD(
    `${state.calYear}-${String(state.calMonth).padStart(2, "0")}-01`,
    -startWeekday
  );
  const todayYMD = todaySaoPauloYMD();
  const weekStart = state.modo === "semana" ? state.lastAgendaBundle?.data_inicio : null;
  const weekEnd = state.modo === "semana" ? state.lastAgendaBundle?.data_fim : null;

  for (let i = 0; i < totalCells; i++) {
    const cellYMD = addDaysYMD(firstCellYMD, i);
    const [cy, cm, cd] = cellYMD.split("-").map(Number);
    const isOtherMonth = cy !== state.calYear || cm !== state.calMonth;
    const isSelected = cellYMD === state.dataRef;
    const isToday = cellYMD === todayYMD;
    const inWeek = Boolean(weekStart && weekEnd && cellYMD >= weekStart && cellYMD <= weekEnd);
    const dayInfo = state.calDaysMap[cellYMD];

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cal-day";
    if (isOtherMonth) btn.classList.add("other-month");
    if (inWeek && !isSelected) btn.classList.add("in-selected-week");
    if (isToday) btn.classList.add("is-today");
    if (isSelected) btn.classList.add("selected");

    const tooltips = [formatLongDayLabelPT(cellYMD)];
    if (dayInfo?.total_agendamentos > 0) {
      tooltips.push(
        `${dayInfo.total_agendamentos} agendamento(s) • ${formatBRL(dayInfo.receita_centavos)}`
      );
    }
    if (dayInfo?.tem_bloqueio) {
      tooltips.push("Bloqueio registrado");
    }
    btn.title = tooltips.join(" — ");

    const numSpan = document.createElement("span");
    numSpan.textContent = String(cd);
    btn.appendChild(numSpan);

    const dots = document.createElement("span");
    dots.className = "cal-dots";
    if (dayInfo?.total_agendamentos > 0) {
      const dotAg = document.createElement("span");
      dotAg.className = "cal-dot-ag";
      dots.appendChild(dotAg);
    }
    if (dayInfo?.tem_bloqueio) {
      const dotBl = document.createElement("span");
      dotBl.className = "cal-dot-bl";
      dots.appendChild(dotBl);
    }
    btn.appendChild(dots);

    btn.addEventListener("click", () => {
      state.dataRef = cellYMD;
      document.getElementById("agenda-date").value = formatDateBRFromYMD(cellYMD);
      if (isOtherMonth) {
        state.calYear = cy;
        state.calMonth = cm;
      }
      refreshAgendaBundle();
    });

    grid.appendChild(btn);
  }
}

function renderAgendaSummaryKpis(bundle) {
  const ativos = state.agendamentos.filter(
    (a) =>
      a.status !== "cancelado" &&
      a.data >= bundle.data_inicio &&
      a.data <= bundle.data_fim
  );
  const receitaCentavos = ativos.reduce((acc, a) => acc + Number(a.preco_centavos || 0), 0);

  document.getElementById("kpi-day-count").textContent = String(ativos.length);
  document.getElementById("kpi-day-count-sub").textContent =
    bundle.modo === "semana" ? "Total da semana" : "Total do dia";
  document.getElementById("kpi-day-revenue").textContent = state.hideRevenue
    ? "R$ •••••"
    : formatBRL(receitaCentavos);
}

function renderAgenda(bundle) {
  const label = document.getElementById("agenda-period-label");
  const subLabel = document.getElementById("agenda-period-sub");
  if (bundle.modo === "dia") {
    label.textContent = formatLongDayLabelPT(bundle.data_inicio);
    subLabel.textContent = formatDateBRFromYMD(bundle.data_inicio);
  } else {
    label.textContent = `Semana de ${formatDateBRFromYMD(bundle.data_inicio)} até ${formatDateBRFromYMD(bundle.data_fim)}`;
    subLabel.textContent = "Visualização semanal da agenda";
  }

  renderAgendaSummaryKpis(bundle);

  const container = document.getElementById("agenda-list");
  container.innerHTML = "";

  const daysCount = bundle.modo === "semana" ? 7 : 1;
  let totalItems = 0;

  for (let i = 0; i < daysCount; i++) {
    const dayYMD = addDaysYMD(bundle.data_inicio, i);
    const ags = state.agendamentos.filter((a) => a.data === dayYMD);
    const bls = state.bloqueios.filter(
      (b) => b.data_inicio <= dayYMD && b.data_fim >= dayYMD
    );

    if (bundle.modo === "semana" && ags.length === 0 && bls.length === 0) {
      continue;
    }

    totalItems += ags.length + bls.length;

    if (bundle.modo === "semana") {
      const hdr = document.createElement("div");
      hdr.className = "day-group-header";
      hdr.textContent = `${formatLongDayLabelPT(dayYMD)} — ${formatDateBRFromYMD(dayYMD)}`;
      container.appendChild(hdr);
    }

    for (const bl of bls) {
      const card = document.createElement("div");
      card.className = "agenda-item bloqueio-item";

      const left = document.createElement("div");
      const title = document.createElement("div");
      title.style.fontWeight = "700";
      title.textContent = `Bloqueio: ${bl.motivo} (${bl.hora_inicio} às ${bl.hora_fim})`;
      left.appendChild(title);

      const btnDel = document.createElement("button");
      btnDel.type = "button";
      btnDel.className = "btn btn-danger btn-sm";
      btnDel.textContent = "Remover bloqueio";
      btnDel.addEventListener("click", async () => {
        await apiFetch(`/api/admin/bloqueios/${bl.id}`, { method: "DELETE" });
        showToast("Bloqueio removido.");
        refreshAgendaBundle();
      });

      card.appendChild(left);
      card.appendChild(btnDel);
      container.appendChild(card);
    }

    // Agrupa agendamentos da mesma sessão (sessao_id não nulo) em bloco contínuo
    const renderedIds = new Set();
    for (const ag of ags) {
      if (renderedIds.has(ag.id)) continue;
      if (ag.sessao_id) {
        const sessionItems = ags.filter((x) => x.sessao_id === ag.sessao_id);
        if (sessionItems.length > 1) {
          sessionItems.forEach((x) => renderedIds.add(x.id));
          container.appendChild(buildSessionGroupCard(sessionItems));
          continue;
        }
      }
      renderedIds.add(ag.id);
      container.appendChild(
        buildAppointmentCard(ag, { showDate: bundle.modo !== "dia" })
      );
    }
  }

  if (totalItems === 0) {
    const emptyBox = document.createElement("div");
    emptyBox.className = "agenda-empty-card";

    const icon = document.createElement("div");
    icon.className = "agenda-empty-icon";
    icon.textContent = "✓";

    const title = document.createElement("div");
    title.className = "agenda-empty-title";
    title.textContent =
      bundle.modo === "dia"
        ? "Sua agenda está livre neste dia"
        : "Sua agenda está livre nesta semana";

    const desc = document.createElement("div");
    desc.className = "agenda-empty-desc";
    desc.textContent =
      bundle.modo === "dia"
        ? `Nenhum agendamento encontrado para ${formatLongDayLabelPT(bundle.data_inicio)}.`
        : `Nenhum agendamento encontrado entre ${formatDateBRFromYMD(bundle.data_inicio)} e ${formatDateBRFromYMD(bundle.data_fim)}.`;

    const btnAdd = document.createElement("button");
    btnAdd.type = "button";
    btnAdd.className = "btn btn-primary";
    btnAdd.textContent = "+ Novo agendamento";
    btnAdd.addEventListener("click", () => openAppointmentModal(null));

    emptyBox.appendChild(icon);
    emptyBox.appendChild(title);
    emptyBox.appendChild(desc);
    emptyBox.appendChild(btnAdd);
    container.appendChild(emptyBox);
  }
}

function buildSessionGroupCard(items) {
  const sorted = [...items].sort((a, b) => Date.parse(a.inicio) - Date.parse(b.inicio));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const totalCentavos = sorted.reduce((acc, a) => acc + Number(a.preco_centavos || 0), 0);
  const anyOverride = sorted.some((a) => a.override_bloqueio);

  const box = document.createElement("div");
  box.className = "session-group";

  const header = document.createElement("div");
  header.className = "session-group-header";

  const left = document.createElement("div");
  const topLine = document.createElement("div");
  topLine.style.display = "flex";
  topLine.style.alignItems = "center";
  topLine.style.gap = "8px";
  topLine.style.flexWrap = "wrap";

  const timeEl = document.createElement("strong");
  timeEl.style.fontSize = "1rem";
  timeEl.textContent = `${first.data_br} • ${first.horario} – ${last.horario_fim}`;
  topLine.appendChild(timeEl);

  const sessBadge = document.createElement("span");
  sessBadge.className = "badge badge-sessao";
  sessBadge.textContent = `Sessão (${sorted.length} procedimentos)`;
  topLine.appendChild(sessBadge);

  if (anyOverride) {
    const ovBadge = document.createElement("span");
    ovBadge.className = "badge badge-override";
    ovBadge.textContent = "Exceção de bloqueio";
    topLine.appendChild(ovBadge);
  }

  const clientLine = document.createElement("div");
  clientLine.style.fontSize = "0.94rem";
  clientLine.style.marginTop = "4px";
  const clientStrong = document.createElement("strong");
  clientStrong.textContent = `Cliente: ${first.cliente_nome}`;
  clientLine.appendChild(clientStrong);

  if (first.cliente_telefone && first.cliente_telefone !== "00000000000") {
    const sep = document.createElement("span");
    sep.style.color = "var(--text-muted)";
    sep.textContent = " • ";
    clientLine.appendChild(sep);

    const wa = document.createElement("a");
    wa.href = `https://wa.me/${whatsappDigits(first.cliente_telefone)}`;
    wa.target = "_blank";
    wa.rel = "noopener";
    wa.textContent = `WhatsApp (${formatPhoneBR(first.cliente_telefone)})`;
    clientLine.appendChild(wa);
  }

  left.appendChild(topLine);
  left.appendChild(clientLine);

  const rightTotal = document.createElement("div");
  rightTotal.style.fontWeight = "700";
  rightTotal.style.color = "var(--primary)";
  rightTotal.textContent = `Total: ${formatBRL(totalCentavos)}`;

  header.appendChild(left);
  header.appendChild(rightTotal);
  box.appendChild(header);

  for (const ag of sorted) {
    const row = document.createElement("div");
    row.className = "session-proc-row";

    const info = document.createElement("div");
    const lbl = document.createElement("div");
    lbl.style.fontWeight = "600";
    lbl.style.fontSize = "0.9rem";
    lbl.textContent = `${ag.horario}–${ag.horario_fim} • ${ag.servico_nome || "Serviço"} (${ag.preco_formatado})`;
    info.appendChild(lbl);

    const isPago = Boolean(ag.forma_pagamento && ag.valor_pago_centavos !== null && ag.valor_pago_centavos !== undefined);

    const st = document.createElement("span");
    st.className = `badge badge-${ag.status}`;
    st.textContent =
      ag.status === "confirmado"
        ? "Confirmado"
        : ag.status === "concluido"
        ? "Concluído"
        : "Cancelado";
    info.appendChild(st);

    if (ag.status === "concluido" && isPago) {
      const pagoBadge = document.createElement("span");
      pagoBadge.className = "badge badge-pago";
      pagoBadge.style.marginLeft = "6px";
      pagoBadge.textContent = `Pago — ${ag.forma_pagamento}`;
      info.appendChild(pagoBadge);
    }

    const actions = document.createElement("div");
    actions.className = "agenda-actions";

    if (ag.status === "confirmado") {
      const btnDone = document.createElement("button");
      btnDone.type = "button";
      btnDone.className = "btn btn-success btn-sm";
      btnDone.textContent = "Concluir";
      btnDone.addEventListener("click", () => openPaymentModal(ag));
      actions.appendChild(btnDone);
    } else if (ag.status === "concluido" && !isPago) {
      const btnRegPag = document.createElement("button");
      btnRegPag.type = "button";
      btnRegPag.className = "btn btn-primary btn-sm";
      btnRegPag.textContent = "Registrar pagamento";
      btnRegPag.addEventListener("click", () => openPaymentModal(ag));
      actions.appendChild(btnRegPag);
    }

    const btnEdit = document.createElement("button");
    btnEdit.type = "button";
    btnEdit.className = "btn btn-outline btn-sm";
    btnEdit.textContent = "Editar";
    btnEdit.addEventListener("click", () => openAppointmentModal(ag));
    actions.appendChild(btnEdit);

    if (ag.status !== "cancelado") {
      const btnCancel = document.createElement("button");
      btnCancel.type = "button";
      btnCancel.className = "btn btn-danger btn-sm";
      btnCancel.textContent = ag.status === "concluido" && isPago ? "Cancelar / Estornar" : "Cancelar";
      btnCancel.addEventListener("click", () => cancelOrReverseAppointment(ag, isPago));
      actions.appendChild(btnCancel);
    }

    row.appendChild(info);
    row.appendChild(actions);
    box.appendChild(row);
  }

  return box;
}

function createMiniWhatsAppIcon() {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "ag-wa-ico");
  const path = document.createElementNS(svgNS, "path");
  path.setAttribute(
    "d",
    "M20.5 11.8a8.5 8.5 0 0 1-12.5 7.5L3.5 20.5l1.3-4.3a8.5 8.5 0 1 1 15.7-4.4z"
  );
  const phone = document.createElementNS(svgNS, "path");
  phone.setAttribute(
    "d",
    "M9.4 8.9c-.2-.4-.4-.4-.7-.4h-.6c-.2 0-.5.1-.7.4-.3.3-1 1-1 2.4s1 2.7 1.2 2.9c.1.2 2 3.1 4.9 4.2 2.4.9 2.9.7 3.4.7.5-.1 1.7-.7 1.9-1.4.2-.7.2-1.2.2-1.4-.1-.1-.3-.2-.6-.4l-1.9-.9c-.3-.1-.5-.2-.7.1-.2.3-.8 1-.9 1.2-.2.2-.3.2-.6.1-.3-.1-1.2-.4-2.3-1.4-.9-.8-1.4-1.7-1.6-2-.2-.3 0-.4.1-.6.1-.1.3-.3.4-.5.1-.2.2-.3.3-.5.1-.2 0-.4 0-.5l-.9-2z"
  );
  svg.appendChild(path);
  svg.appendChild(phone);
  return svg;
}

function formatShortDateFromBR(dataBr) {
  if (!dataBr || !dataBr.includes("/")) return dataBr || "";
  const parts = dataBr.split("/");
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : dataBr;
}

function buildAppointmentCard(ag, opts = {}) {
  const showDate = opts.showDate !== false;
  const card = document.createElement("div");
  card.className = `agenda-item ag-card status-${ag.status}`;

  const body = document.createElement("div");
  body.className = "ag-body";

  const isPago = Boolean(
    ag.forma_pagamento &&
      ag.valor_pago_centavos !== null &&
      ag.valor_pago_centavos !== undefined
  );

  // Linha 1 (Topo): horário em destaque à esquerda (+ data curta quando não for o dia selecionado) e selo de status à direita
  const topLine = document.createElement("div");
  topLine.className = "ag-row-top";

  const timeEl = document.createElement("span");
  timeEl.className = "ag-time";
  const shortDate = formatShortDateFromBR(ag.data_br);
  timeEl.textContent = showDate && shortDate
    ? `${shortDate} • ${ag.horario}–${ag.horario_fim}`
    : `${ag.horario}–${ag.horario_fim}`;
  topLine.appendChild(timeEl);

  const badgesWrap = document.createElement("div");
  badgesWrap.className = "ag-badges";

  const statusBadge = document.createElement("span");
  statusBadge.className = `badge badge-mini badge-${ag.status}`;
  statusBadge.textContent =
    ag.status === "confirmado"
      ? "Confirmado"
      : ag.status === "concluido"
      ? "Concluído"
      : "Cancelado";
  badgesWrap.appendChild(statusBadge);

  if (ag.status === "concluido" && isPago) {
    const pagoBadge = document.createElement("span");
    pagoBadge.className = "badge badge-mini badge-pago";
    pagoBadge.textContent = `Pago — ${ag.forma_pagamento}`;
    badgesWrap.appendChild(pagoBadge);
  }

  if (ag.override_bloqueio) {
    const ovBadge = document.createElement("span");
    ovBadge.className = "badge badge-mini badge-override";
    ovBadge.textContent = "Exceção de bloqueio";
    badgesWrap.appendChild(ovBadge);
  }

  if (ag.serie_id) {
    const serBadge = document.createElement("span");
    serBadge.className = "badge badge-mini badge-recorrente";
    serBadge.textContent = "Série recorrente";
    badgesWrap.appendChild(serBadge);
  }

  if (ag.sessao_id) {
    const sesBadge = document.createElement("span");
    sesBadge.className = "badge badge-mini badge-sessao";
    const qtdSessao = opts.sessaoCount && opts.sessaoCount > 1 ? ` (${opts.sessaoCount} proc.)` : "";
    sesBadge.textContent = `Sessão${qtdSessao}`;
    badgesWrap.appendChild(sesBadge);
  }

  if (!ag.ia_ativa) {
    const iaBadge = document.createElement("span");
    iaBadge.className = "badge badge-mini badge-warning";
    iaBadge.textContent = "IA Pausada";
    badgesWrap.appendChild(iaBadge);
  }

  topLine.appendChild(badgesWrap);

  // Linha 2 (Principal): nome do serviço em negrito à esquerda, preço à direita na mesma linha
  const mainLine = document.createElement("div");
  mainLine.className = "ag-row-main";

  const srvName = document.createElement("span");
  srvName.className = "ag-service";
  srvName.textContent = ag.servico_nome || "Serviço";

  const priceEl = document.createElement("span");
  priceEl.className = "ag-price";
  const valorExibido =
    ag.status === "concluido" && isPago && ag.valor_pago_formatado
      ? ag.valor_pago_centavos !== ag.preco_centavos
        ? `${ag.valor_pago_formatado}`
        : ag.valor_pago_formatado
      : ag.preco_formatado;
  priceEl.textContent = valorExibido;
  if (
    ag.status === "concluido" &&
    isPago &&
    ag.valor_pago_centavos !== ag.preco_centavos &&
    ag.preco_formatado
  ) {
    priceEl.title = `Valor do serviço: ${ag.preco_formatado}`;
  }

  mainLine.appendChild(srvName);
  mainLine.appendChild(priceEl);

  // Linha 3 (Cliente): inicial, nome da cliente, WhatsApp discreto com ícone e selo pequeno da origem
  const clientLine = document.createElement("div");
  clientLine.className = "ag-row-client";

  const dot = document.createElement("span");
  dot.className = "ag-client-dot";
  dot.textContent = (ag.cliente_nome || "C").trim().charAt(0).toUpperCase();
  clientLine.appendChild(dot);

  const clientName = document.createElement("span");
  clientName.className = "ag-client-name";
  clientName.textContent = ag.cliente_nome;
  clientLine.appendChild(clientName);

  if (ag.cliente_telefone && ag.cliente_telefone !== "00000000000") {
    const wa = document.createElement("a");
    wa.className = "ag-client-wa";
    wa.href = `https://wa.me/${whatsappDigits(ag.cliente_telefone)}`;
    wa.target = "_blank";
    wa.rel = "noopener";
    wa.title = `Abrir WhatsApp (${formatPhoneBR(ag.cliente_telefone)})`;
    wa.appendChild(createMiniWhatsAppIcon());
    const telText = document.createElement("span");
    telText.textContent = formatPhoneBR(ag.cliente_telefone);
    wa.appendChild(telText);
    clientLine.appendChild(wa);
  }

  const originBadge = document.createElement("span");
  originBadge.className = `badge badge-origin-mini badge-${ag.origem}`;
  originBadge.textContent = ag.origem === "whatsapp" ? "WhatsApp" : "Site";
  clientLine.appendChild(originBadge);

  body.appendChild(topLine);
  body.appendChild(mainLine);
  body.appendChild(clientLine);

  // Linha de ações compactas (em uma única linha no mobile e no desktop)
  const actions = document.createElement("div");
  actions.className = "agenda-actions ag-actions";

  // Agendamento cancelado pode ser reativado; concluído NUNCA mostra Confirmar nem Concluir
  if (ag.status === "cancelado") {
    const btnConfirm = document.createElement("button");
    btnConfirm.type = "button";
    btnConfirm.className = "btn btn-success btn-ag";
    btnConfirm.textContent = "Confirmar";
    btnConfirm.addEventListener("click", () => patchAppointment(ag.id, { status: "confirmado" }));
    actions.appendChild(btnConfirm);
  }

  if (ag.status === "confirmado") {
    const btnDone = document.createElement("button");
    btnDone.type = "button";
    btnDone.className = "btn btn-success btn-ag";
    btnDone.textContent = "Concluir";
    btnDone.addEventListener("click", () => openPaymentModal(ag));
    actions.appendChild(btnDone);
  } else if (ag.status === "concluido" && !isPago) {
    const btnRegPag = document.createElement("button");
    btnRegPag.type = "button";
    btnRegPag.className = "btn btn-primary btn-ag";
    btnRegPag.textContent = "Registrar pagamento";
    btnRegPag.addEventListener("click", () => openPaymentModal(ag));
    actions.appendChild(btnRegPag);
  }

  const btnEdit = document.createElement("button");
  btnEdit.type = "button";
  btnEdit.className = "btn btn-outline btn-ag";
  btnEdit.textContent = "Editar";
  btnEdit.addEventListener("click", () => openAppointmentModal(ag));
  actions.appendChild(btnEdit);

  if (ag.status === "confirmado") {
    const btnToggleIa = document.createElement("button");
    btnToggleIa.type = "button";
    btnToggleIa.className = ag.ia_ativa ? "btn btn-warning btn-ag" : "btn btn-outline btn-ag";
    btnToggleIa.textContent = ag.ia_ativa ? "Pausar IA" : "Ativar IA";
    btnToggleIa.addEventListener("click", () =>
      patchAppointment(ag.id, { ia_ativa: !ag.ia_ativa })
    );
    actions.appendChild(btnToggleIa);
  }

  if (ag.status !== "cancelado") {
    const btnCancel = document.createElement("button");
    btnCancel.type = "button";
    btnCancel.className = "btn btn-danger btn-ag";
    btnCancel.textContent =
      ag.status === "concluido" && isPago ? "Cancelar / Estornar" : "Cancelar";
    btnCancel.addEventListener("click", () => cancelOrReverseAppointment(ag, isPago));
    actions.appendChild(btnCancel);
  }

  if (ag.serie_id && ag.status === "confirmado") {
    const btnCancelSerie = document.createElement("button");
    btnCancelSerie.type = "button";
    btnCancelSerie.className = "btn btn-outline btn-ag";
    btnCancelSerie.textContent = "Cancelar série";
    btnCancelSerie.addEventListener("click", () => cancelSeriesFuture(ag.serie_id));
    actions.appendChild(btnCancelSerie);
  }

  card.appendChild(body);
  card.appendChild(actions);
  return card;
}

async function cancelOrReverseAppointment(ag, isPago) {
  if (isPago) {
    const ok = window.confirm(
      `Cancelar e estornar o atendimento de ${ag.cliente_nome}? O lançamento financeiro deste pagamento também será estornado.`
    );
    if (!ok) return;
  }
  await patchAppointment(ag.id, { status: "cancelado" });
}

async function cancelSeriesFuture(serieId) {
  if (
    !window.confirm(
      "Cancelar todas as ocorrências FUTURAS desta série recorrente? (Atendimentos já realizados ou passados não serão alterados.)"
    )
  ) {
    return;
  }
  try {
    const res = await apiFetch(`/api/admin/series/${serieId}/cancelar-futuros`, {
      method: "POST",
    });
    showToast(`${res.cancelados} ocorrência(s) futura(s) cancelada(s).`);
    elModalAg.classList.add("hidden");
    await ensureAllClientesCache(true);
    await refreshActiveViews();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function patchAppointment(id, patch) {
  try {
    await apiFetch(`/api/admin/agendamentos/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    showToast("Agendamento atualizado.");
    await refreshActiveViews();
  } catch (err) {
    if (err.status === 409 && err.data?.requer_confirmacao_override) {
      const ok = window.confirm(err.data.erro);
      if (ok) {
        return patchAppointment(id, { ...patch, override_bloqueio: true });
      }
      return;
    }
    showToast(err.message, "error");
  }
}

// Modal de Agendamento (Novo / Editar)
const elModalAg = document.getElementById("modal-agendamento");

function populateServiceSelect() {
  const sel = document.getElementById("ag-servico");
  sel.innerHTML = "";
  for (const s of state.servicos) {
    const opt = document.createElement("option");
    opt.value = String(s.id);
    opt.textContent = `${s.nome} (${formatBRL(s.preco_centavos)} - ${s.duracao_minutos} min)`;
    sel.appendChild(opt);
  }
}

function addMinutesToTimeHM(timeHM, minutes) {
  if (!timeHM || !timeHM.includes(":")) return "";
  const [h, m] = timeHM.split(":").map(Number);
  const total = h * 60 + m + minutes;
  const hh = Math.floor(total / 60) % 24;
  const mm = total % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function renderAdminExtraProcs() {
  const list = document.getElementById("ag-extra-procs-list");
  list.innerHTML = "";
  state.agExtraProcIds.forEach((srvId, idx) => {
    const row = document.createElement("div");
    row.className = "extra-proc-item";

    const sel = document.createElement("select");
    sel.style.flex = "1";
    for (const s of state.servicos) {
      const opt = document.createElement("option");
      opt.value = String(s.id);
      opt.textContent = `${s.nome} (${formatBRL(s.preco_centavos)} - ${s.duracao_minutos} min)`;
      if (s.id === srvId) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener("change", () => {
      state.agExtraProcIds[idx] = Number(sel.value);
      updateAdminSessionPreview();
    });

    const btnRem = document.createElement("button");
    btnRem.type = "button";
    btnRem.className = "btn btn-danger btn-sm";
    btnRem.textContent = "Remover";
    btnRem.addEventListener("click", () => {
      state.agExtraProcIds.splice(idx, 1);
      renderAdminExtraProcs();
      updateAdminSessionPreview();
    });

    row.appendChild(sel);
    row.appendChild(btnRem);
    list.appendChild(row);
  });
  updateAdminSessionPreview();
}

function setAgDurationFields(totalMinutos) {
  const total = Math.max(5, Math.round(Number(totalMinutos || 60)));
  const h = Math.floor(total / 60);
  const m = total % 60;
  document.getElementById("ag-duracao-horas").value = String(h);
  document.getElementById("ag-duracao-minutos").value = String(m);
  updateAgDurationSummaryText();
}

function readAgDurationMinutes() {
  const h = Math.max(0, Number(document.getElementById("ag-duracao-horas").value || 0));
  const m = Math.max(0, Number(document.getElementById("ag-duracao-minutos").value || 0));
  return Math.max(5, Math.round(h * 60 + m));
}

function updateAgDurationSummaryText() {
  const resumo = document.getElementById("ag-duracao-resumo");
  if (!resumo) return;
  const min = readAgDurationMinutes();
  resumo.textContent = `${formatDurationHM(min)} (só para este agendamento)`;
}

function updateAdminSessionPreview() {
  const preview = document.getElementById("ag-session-preview");
  if (!preview) return;
  const primaryId = Number(document.getElementById("ag-servico").value);
  const ids = [primaryId, ...state.agExtraProcIds].filter((n) => n > 0);
  const startHM = document.getElementById("ag-horario").value || "14:00";
  const customPrimaryMin = readAgDurationMinutes();

  let cursor = startHM;
  let totalCentavos = 0;
  let totalMin = 0;
  const parts = [];

  ids.forEach((sid, index) => {
    const srv = state.servicos.find((s) => s.id === sid);
    if (!srv) return;
    const durMin = index === 0 ? customPrimaryMin : srv.duracao_minutos;
    const endHM = addMinutesToTimeHM(cursor, durMin);
    parts.push(`${srv.nome} (${cursor}–${endHM})`);
    cursor = endHM;
    totalCentavos += srv.preco_centavos;
    totalMin += durMin;
  });

  if (ids.length <= 1) {
    preview.textContent = parts[0]
      ? `Horário previsto: ${parts[0]} • ${formatBRL(totalCentavos)}`
      : "";
  } else {
    preview.textContent = `Sessão (${totalMin} min): ${parts.join(" + ")} — Total: ${formatBRL(totalCentavos)}`;
  }
}

document.getElementById("ag-servico").addEventListener("change", () => {
  const sid = Number(document.getElementById("ag-servico").value);
  const srv = state.servicos.find((s) => s.id === sid);
  if (srv) {
    setAgDurationFields(srv.duracao_minutos);
  }
  updateAdminSessionPreview();
});
document.getElementById("ag-horario").addEventListener("change", updateAdminSessionPreview);
["ag-duracao-horas", "ag-duracao-minutos"].forEach((id) => {
  document.getElementById(id).addEventListener("input", () => {
    updateAgDurationSummaryText();
    updateAdminSessionPreview();
    invalidateUnifiedRecurringPreview();
  });
});

document.getElementById("ag-cliente-nome").addEventListener("input", async (e) => {
  await ensureAllClientesCache();
  document.getElementById("ag-telefone-dropdown").classList.add("hidden");
  renderClientAutocompleteDropdown(
    document.getElementById("ag-cliente-dropdown"),
    e.target.value,
    (cli) => {
      document.getElementById("ag-cliente-nome").value = cli.nome;
      document.getElementById("ag-cliente-telefone").value = formatPhoneBR(cli.telefone);
      invalidateUnifiedRecurringPreview();
    }
  );
});

document.getElementById("ag-cliente-telefone").addEventListener("input", async (e) => {
  await ensureAllClientesCache();
  document.getElementById("ag-cliente-dropdown").classList.add("hidden");
  renderClientAutocompleteDropdown(
    document.getElementById("ag-telefone-dropdown"),
    e.target.value,
    (cli) => {
      document.getElementById("ag-cliente-nome").value = cli.nome;
      document.getElementById("ag-cliente-telefone").value = formatPhoneBR(cli.telefone);
      invalidateUnifiedRecurringPreview();
    }
  );
});
document.getElementById("btn-ag-add-proc").addEventListener("click", () => {
  const firstActive = state.servicos.find((s) => s.ativo) || state.servicos[0];
  if (!firstActive) return;
  state.agExtraProcIds.push(firstActive.id);
  renderAdminExtraProcs();
});

function weekdayFromYMD(ymd) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return 5;
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay();
}

function invalidateUnifiedRecurringPreview() {
  state.recPreviaOk = false;
  const box = document.getElementById("ag-rec-previa-box");
  if (box) box.classList.add("hidden");
}

function syncUnifiedRecurrenceUI() {
  const isEditing = Boolean(document.getElementById("ag-id").value);
  const toggleWrap = document.getElementById("ag-recorrente-toggle-wrap");
  const toggleChk = document.getElementById("ag-recorrente-ativo");
  const recFields = document.getElementById("ag-recorrente-fields");
  const extraProcsBox = document.getElementById("ag-extra-procs-container");
  const dataLabel = document.getElementById("ag-data-label");
  const saveBtn = document.getElementById("btn-ag-salvar");

  if (isEditing) {
    toggleWrap.classList.add("hidden");
    recFields.classList.add("hidden");
    extraProcsBox.classList.add("hidden");
    dataLabel.textContent = "Data";
    saveBtn.textContent = "Salvar";
    return;
  }

  toggleWrap.classList.remove("hidden");
  const isRec = Boolean(toggleChk.checked);
  if (isRec) {
    recFields.classList.remove("hidden");
    extraProcsBox.classList.add("hidden");
    dataLabel.textContent = "Data de início";
    saveBtn.textContent = "Confirmar e criar série";
  } else {
    recFields.classList.add("hidden");
    extraProcsBox.classList.remove("hidden");
    dataLabel.textContent = "Data";
    saveBtn.textContent = "Salvar";
  }
}

function buildUnifiedRecurringPayload() {
  const numVal = document.getElementById("ag-rec-num-ocorrencias").value;
  const fimRaw = document.getElementById("ag-rec-data-fim").value.trim();
  const fimVal = fimRaw ? parseDateBRToYMD(fimRaw) : null;
  const dataInicioYMD = parseDateBRToYMD(document.getElementById("ag-data").value);
  return {
    cliente_nome: document.getElementById("ag-cliente-nome").value.trim(),
    cliente_telefone: document.getElementById("ag-cliente-telefone").value.trim(),
    servico_id: Number(document.getElementById("ag-servico").value),
    duracao_minutos: readAgDurationMinutes(),
    dia_semana: Number(document.getElementById("ag-rec-dia-semana").value),
    horario: document.getElementById("ag-horario").value,
    frequencia: document.getElementById("ag-rec-frequencia").value,
    data_inicio: dataInicioYMD || state.dataRef,
    num_ocorrencias: fimVal ? undefined : Number(numVal || 4),
    data_fim: fimVal || undefined,
    override_bloqueio: document.getElementById("ag-rec-override").checked,
  };
}

async function fetchUnifiedRecurringPreview() {
  const payload = buildUnifiedRecurringPayload();
  const res = await apiFetch("/api/admin/recorrente/previa", {
    method: "POST",
    body: JSON.stringify(payload),
  });

  const box = document.getElementById("ag-rec-previa-box");
  const summary = document.getElementById("ag-rec-previa-summary");
  const list = document.getElementById("ag-rec-previa-list");
  list.innerHTML = "";

  summary.textContent = `Prévia (${res.servico.nome}): ${res.total_livres} data(s) livre(s) para criar, ${res.total_puladas} pulada(s).`;

  for (const oc of res.ocorrencias || []) {
    const row = document.createElement("div");
    row.className = `preview-item ${oc.status}`;

    const left = document.createElement("span");
    left.textContent = `${oc.dia_semana}, ${oc.data_br} • ${oc.horario}–${oc.horario_fim}`;

    const right = document.createElement("span");
    right.style.fontWeight = "600";
    right.textContent =
      oc.status === "livre"
        ? oc.usa_override
          ? "Será criada (exceção de bloqueio)"
          : "Livre — será criada"
        : `Pulada: ${oc.motivo_pulada || "ocupada"}`;

    row.appendChild(left);
    row.appendChild(right);
    list.appendChild(row);
  }

  box.classList.remove("hidden");
  state.recPreviaOk = res.total_livres > 0;
  return res;
}

document.getElementById("ag-recorrente-ativo").addEventListener("change", () => {
  const dataYmd = parseDateBRToYMD(document.getElementById("ag-data").value);
  if (document.getElementById("ag-recorrente-ativo").checked && dataYmd) {
    document.getElementById("ag-rec-dia-semana").value = String(weekdayFromYMD(dataYmd));
  }
  invalidateUnifiedRecurringPreview();
  syncUnifiedRecurrenceUI();
});

document.getElementById("ag-data").addEventListener("change", (e) => {
  const dataYmd = parseDateBRToYMD(e.target.value);
  if (dataYmd) {
    document.getElementById("ag-rec-dia-semana").value = String(weekdayFromYMD(dataYmd));
  }
  invalidateUnifiedRecurringPreview();
});

[
  "ag-cliente-nome",
  "ag-cliente-telefone",
  "ag-servico",
  "ag-horario",
  "ag-rec-frequencia",
  "ag-rec-dia-semana",
  "ag-rec-num-ocorrencias",
  "ag-rec-data-fim",
  "ag-rec-override",
].forEach((id) => {
  document.getElementById(id).addEventListener("change", invalidateUnifiedRecurringPreview);
});

document.getElementById("btn-ag-rec-previa").addEventListener("click", async () => {
  try {
    await fetchUnifiedRecurringPreview();
  } catch (err) {
    showToast(err.message, "error");
  }
});

function openAppointmentModal(ag = null, prefill = null) {
  populateServiceSelect();
  ensureAllClientesCache();
  closeAllClientDropdowns();
  const editFields = document.getElementById("ag-edit-only-fields");
  const serieActions = document.getElementById("ag-serie-actions");
  const toggleChk = document.getElementById("ag-recorrente-ativo");
  state.agExtraProcIds = [];
  state.editingSerieId = null;
  invalidateUnifiedRecurringPreview();

  if (ag) {
    document.getElementById("modal-ag-title").textContent = "Editar Agendamento";
    document.getElementById("ag-id").value = String(ag.id);
    document.getElementById("ag-cliente-nome").value = ag.cliente_nome;
    document.getElementById("ag-cliente-telefone").value = formatPhoneBR(ag.cliente_telefone);
    document.getElementById("ag-servico").value = String(ag.servico_id);
    setAgDurationFields(ag.duracao_atendimento_minutos || ag.duracao_minutos || 60);
    document.getElementById("ag-data").value = formatDateBRFromYMD(ag.data);
    document.getElementById("ag-horario").value = ag.horario;
    document.getElementById("ag-status").value = ag.status;
    document.getElementById("ag-ia-ativa").value = String(ag.ia_ativa);
    toggleChk.checked = false;
    editFields.classList.remove("hidden");
    if (ag.serie_id) {
      state.editingSerieId = ag.serie_id;
      serieActions.classList.remove("hidden");
    } else {
      serieActions.classList.add("hidden");
    }
  } else {
    document.getElementById("modal-ag-title").textContent = "Novo Agendamento";
    document.getElementById("ag-id").value = "";
    document.getElementById("ag-cliente-nome").value = prefill?.cliente_nome || "";
    document.getElementById("ag-cliente-telefone").value = prefill?.cliente_telefone
      ? formatPhoneBR(prefill.cliente_telefone)
      : "";
    const selectedSrvId = Number(document.getElementById("ag-servico").value);
    const selectedSrv = state.servicos.find((s) => s.id === selectedSrvId) || state.servicos[0];
    setAgDurationFields(selectedSrv ? selectedSrv.duracao_minutos : 90);
    const dataInicial = state.dataRef || todaySaoPauloYMD();
    document.getElementById("ag-data").value = formatDateBRFromYMD(dataInicial);
    document.getElementById("ag-horario").value = "14:00";
    document.getElementById("ag-rec-frequencia").value = "semanal";
    document.getElementById("ag-rec-dia-semana").value = String(weekdayFromYMD(dataInicial));
    document.getElementById("ag-rec-num-ocorrencias").value = "4";
    document.getElementById("ag-rec-data-fim").value = "";
    document.getElementById("ag-rec-override").checked = false;
    toggleChk.checked = Boolean(prefill?.recorrente);
    editFields.classList.add("hidden");
    serieActions.classList.add("hidden");
    renderAdminExtraProcs();
  }

  syncUnifiedRecurrenceUI();
  elModalAg.classList.remove("hidden");
}

document.getElementById("btn-ag-cancelar-serie").addEventListener("click", () => {
  if (state.editingSerieId) {
    cancelSeriesFuture(state.editingSerieId);
  }
});

document.getElementById("btn-new-appointment").addEventListener("click", () => {
  openAppointmentModal(null);
});

document.getElementById("btn-todos-new-ag").addEventListener("click", () => {
  openAppointmentModal(null);
});

document.getElementById("btn-close-ag-modal").addEventListener("click", () => {
  elModalAg.classList.add("hidden");
});

async function submitAppointmentModal(overrideBloqueio = false) {
  const id = document.getElementById("ag-id").value;
  const isRecorrente = !id && document.getElementById("ag-recorrente-ativo").checked;

  if (isRecorrente) {
    try {
      if (!state.recPreviaOk) {
        const prev = await fetchUnifiedRecurringPreview();
        if (prev.total_livres > 0) {
          showToast(
            "Confira a prévia das datas abaixo e clique novamente em 'Confirmar e criar série'.",
            "warning"
          );
        } else {
          showToast("Nenhuma data livre encontrada nesta prévia.", "error");
        }
        return;
      }

      const recPayload = buildUnifiedRecurringPayload();
      const res = await apiFetch("/api/admin/recorrente", {
        method: "POST",
        body: JSON.stringify(recPayload),
      });
      showToast(
        `Série criada! ${res.total_criados} agendamento(s) gravado(s)${
          res.total_puladas > 0 ? ` e ${res.total_puladas} data(s) pulada(s).` : "."
        }`
      );
      elModalAg.classList.add("hidden");
      await refreshActiveViews();
    } catch (err) {
      showToast(err.message, "error");
    }
    return;
  }

  const servicoPrincipal = Number(document.getElementById("ag-servico").value);
  const agDataYmd = parseDateBRToYMD(document.getElementById("ag-data").value);
  if (!agDataYmd) {
    showToast("Informe a data no formato dd/mm/aaaa (ex: 22/12/2026).", "error");
    return;
  }
  const duracaoAtendimentoMinutos = readAgDurationMinutes();
  const payload = {
    cliente_nome: document.getElementById("ag-cliente-nome").value.trim(),
    cliente_telefone: document.getElementById("ag-cliente-telefone").value.trim(),
    servico_id: servicoPrincipal,
    duracao_minutos: duracaoAtendimentoMinutos,
    data: agDataYmd,
    horario: document.getElementById("ag-horario").value,
    override_bloqueio: overrideBloqueio,
  };

  try {
    if (id) {
      payload.status = document.getElementById("ag-status").value;
      payload.ia_ativa = document.getElementById("ag-ia-ativa").value === "true";
      await apiFetch(`/api/admin/agendamentos/${id}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      showToast("Agendamento editado com sucesso!");
    } else {
      payload.servico_ids = [servicoPrincipal, ...state.agExtraProcIds];
      const res = await apiFetch("/api/admin/agendamentos", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const qtd = (res.agendamentos || []).length;
      showToast(
        qtd > 1
          ? `Sessão com ${qtd} procedimentos criada!`
          : res.override_bloqueio
          ? "Agendamento criado em horário liberado (exceção)!"
          : "Agendamento criado!"
      );
    }
    elModalAg.classList.add("hidden");
    await ensureAllClientesCache(true);
    await refreshActiveViews();
  } catch (err) {
    if (err.status === 409 && err.data?.requer_confirmacao_override && !overrideBloqueio) {
      const confirmar = window.confirm(err.data.erro);
      if (confirmar) {
        return submitAppointmentModal(true);
      }
      return;
    }
    showToast(err.message, "error");
  }
}

document.getElementById("form-modal-agendamento").addEventListener("submit", async (e) => {
  e.preventDefault();
  await submitAppointmentModal(false);
});

// ABA 2: Bloqueios & Funcionamento
document.getElementById("bl-dia-inteiro").addEventListener("change", (e) => {
  const row = document.getElementById("bl-hours-row");
  if (e.target.checked) row.classList.add("hidden");
  else row.classList.remove("hidden");
});

document.getElementById("form-bloqueio").addEventListener("submit", async (e) => {
  e.preventDefault();
  const motivoBase = document.getElementById("bl-motivo").value;
  const detalhe = document.getElementById("bl-detalhe").value.trim();
  const motivo = detalhe ? `${motivoBase} (${detalhe})` : motivoBase;
  const diaInteiro = document.getElementById("bl-dia-inteiro").checked;

  const blDataYmd = parseDateBRToYMD(document.getElementById("bl-data").value);
  if (!blDataYmd) {
    showToast("Informe a data do bloqueio no formato dd/mm/aaaa.", "error");
    return;
  }

  try {
    await apiFetch("/api/admin/bloqueios", {
      method: "POST",
      body: JSON.stringify({
        data_inicio: blDataYmd,
        dia_inteiro: diaInteiro,
        hora_inicio: document.getElementById("bl-inicio").value,
        hora_fim: document.getElementById("bl-fim").value,
        motivo,
      }),
    });
    document.getElementById("bl-detalhe").value = "";
    showToast("Bloqueio salvo na agenda.");
    await loadAllBloqueios();
    await refreshAgendaBundle();
  } catch (err) {
    showToast(err.message, "error");
  }
});

async function loadAllBloqueios() {
  try {
    const data = await apiFetch("/api/admin/bloqueios");
    const container = document.getElementById("bloqueios-list");
    container.innerHTML = "";
    const lista = data.bloqueios || [];

    if (lista.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "Nenhum bloqueio avulso cadastrado.";
      container.appendChild(empty);
      return;
    }

    for (const b of lista) {
      const row = document.createElement("div");
      row.className = "agenda-item bloqueio-item";
      const txt = document.createElement("div");
      txt.textContent = `${b.data_inicio_br} • ${b.hora_inicio} às ${b.hora_fim} — ${b.motivo}`;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-danger btn-sm";
      btn.textContent = "Excluir";
      btn.addEventListener("click", async () => {
        await apiFetch(`/api/admin/bloqueios/${b.id}`, { method: "DELETE" });
        showToast("Bloqueio removido.");
        await loadAllBloqueios();
        await refreshAgendaBundle();
      });

      row.appendChild(txt);
      row.appendChild(btn);
      container.appendChild(row);
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

function renderConfigForms() {
  const cfg = state.configuracoes;
  if (!cfg) return;

  document.getElementById("cfg-inicio").value = cfg.horario_inicio;
  document.getElementById("cfg-fim").value = cfg.horario_fim;
  document.getElementById("cfg-almoco-ativo").checked = cfg.almoco_ativo;
  document.getElementById("cfg-almoco-inicio").value = cfg.almoco_inicio;
  document.getElementById("cfg-almoco-fim").value = cfg.almoco_fim;

  const diasBox = document.getElementById("cfg-dias");
  diasBox.innerHTML = "";
  DIAS_NOMES.forEach((nome, idx) => {
    const lbl = document.createElement("label");
    lbl.className = "weekday-chip";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.value = String(idx);
    chk.checked = cfg.dias_funcionamento.includes(idx);
    chk.style.width = "auto";
    const sp = document.createElement("span");
    sp.textContent = nome;
    lbl.appendChild(chk);
    lbl.appendChild(sp);
    diasBox.appendChild(lbl);
  });

  document.getElementById("cfg-nome-assistente").value = cfg.nome_assistente;
  document.getElementById("cfg-saudacao").value = cfg.saudacao;
  document.getElementById("cfg-tom").value = cfg.tom_assistente;
  document.getElementById("cfg-emoji").value = cfg.usar_emoji;
}

document.getElementById("form-funcionamento").addEventListener("submit", async (e) => {
  e.preventDefault();
  const dias = Array.from(
    document.querySelectorAll("#cfg-dias input[type='checkbox']:checked")
  ).map((el) => Number(el.value));

  try {
    await apiFetch("/api/admin/configuracoes", {
      method: "PATCH",
      body: JSON.stringify({
        horario_inicio: document.getElementById("cfg-inicio").value,
        horario_fim: document.getElementById("cfg-fim").value,
        dias_funcionamento: dias,
        almoco_ativo: document.getElementById("cfg-almoco-ativo").checked,
        almoco_inicio: document.getElementById("cfg-almoco-inicio").value,
        almoco_fim: document.getElementById("cfg-almoco-fim").value,
      }),
    });
    showToast("Horário de funcionamento atualizado!");
    await refreshAgendaBundle();
  } catch (err) {
    showToast(err.message, "error");
  }
});

// ABA 3: Serviços
function renderAdminServices() {
  const container = document.getElementById("admin-services-list");
  container.innerHTML = "";

  for (const s of state.servicos) {
    const item = document.createElement("div");
    item.className = "agenda-item";
    if (!s.ativo) item.style.opacity = "0.6";

    const left = document.createElement("div");
    const title = document.createElement("div");
    title.style.fontWeight = "700";
    title.textContent = s.nome + (s.ativo ? "" : " (Inativo)");
    left.appendChild(title);

    if (s.confirmar_duracao) {
      const warn = document.createElement("span");
      warn.className = "badge badge-warning";
      warn.style.marginTop = "4px";
      warn.textContent = "Confirme a duração exata clicando em Editar";
      left.appendChild(warn);
    }

    const sub = document.createElement("div");
    sub.style.fontSize = "0.88rem";
    sub.style.color = "var(--text-muted)";
    sub.textContent = `${formatBRL(s.preco_centavos)} • ${s.duracao_minutos} minutos`;
    left.appendChild(sub);

    const btnEdit = document.createElement("button");
    btnEdit.type = "button";
    btnEdit.className = "btn btn-outline btn-sm";
    btnEdit.textContent = "Editar";
    btnEdit.addEventListener("click", () => openServiceModal(s));

    item.appendChild(left);
    item.appendChild(btnEdit);
    container.appendChild(item);
  }
}

const elModalSrv = document.getElementById("modal-servico");

function openServiceModal(srv = null) {
  if (srv) {
    document.getElementById("modal-srv-title").textContent = "Editar Serviço";
    document.getElementById("srv-id").value = String(srv.id);
    document.getElementById("srv-nome").value = srv.nome;
    document.getElementById("srv-preco").value = (srv.preco_centavos / 100).toFixed(2);
    document.getElementById("srv-duracao").value = String(srv.duracao_minutos);
    document.getElementById("srv-ativo").checked = srv.ativo;
  } else {
    document.getElementById("modal-srv-title").textContent = "Novo Serviço";
    document.getElementById("srv-id").value = "";
    document.getElementById("srv-nome").value = "";
    document.getElementById("srv-preco").value = "";
    document.getElementById("srv-duracao").value = "90";
    document.getElementById("srv-ativo").checked = true;
  }
  elModalSrv.classList.remove("hidden");
}

document.getElementById("btn-new-service").addEventListener("click", () => {
  openServiceModal(null);
});

document.getElementById("btn-close-srv-modal").addEventListener("click", () => {
  elModalSrv.classList.add("hidden");
});

document.getElementById("form-modal-servico").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("srv-id").value;
  const precoReais = Number(document.getElementById("srv-preco").value);
  const payload = {
    nome: document.getElementById("srv-nome").value.trim(),
    preco_centavos: Math.round(precoReais * 100),
    duracao_minutos: Number(document.getElementById("srv-duracao").value),
    ativo: document.getElementById("srv-ativo").checked,
    confirmar_duracao: false,
  };

  try {
    if (id) {
      await apiFetch(`/api/admin/servicos/${id}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      showToast("Serviço atualizado!");
    } else {
      await apiFetch("/api/admin/servicos", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("Serviço adicionado!");
    }
    elModalSrv.classList.add("hidden");
    await refreshAgendaBundle();
  } catch (err) {
    showToast(err.message, "error");
  }
});

// ABA 4: Assistente WhatsApp & Simulador
document.getElementById("form-assistente").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await apiFetch("/api/admin/configuracoes", {
      method: "PATCH",
      body: JSON.stringify({
        nome_assistente: document.getElementById("cfg-nome-assistente").value.trim(),
        saudacao: document.getElementById("cfg-saudacao").value.trim(),
        tom_assistente: document.getElementById("cfg-tom").value.trim(),
        usar_emoji: document.getElementById("cfg-emoji").value,
      }),
    });
    showToast("Personalidade da assistente atualizada!");
    await refreshAgendaBundle();
  } catch (err) {
    showToast(err.message, "error");
  }
});

document.getElementById("form-simulador").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("sim-input");
  const btn = document.getElementById("btn-sim-send");
  const texto = input.value.trim();
  if (!texto) return;

  const chatLog = document.getElementById("sim-chat-log");
  if (chatLog.querySelector(".empty-state")) chatLog.innerHTML = "";

  const uBubble = document.createElement("div");
  uBubble.className = "chat-bubble user";
  uBubble.textContent = texto;
  chatLog.appendChild(uBubble);
  chatLog.scrollTop = chatLog.scrollHeight;

  input.value = "";
  btn.disabled = true;

  try {
    const res = await apiFetch("/api/admin/simular-whatsapp", {
      method: "POST",
      body: JSON.stringify({
        telefone: "5511999990000",
        mensagem: texto,
      }),
    });

    const aBubble = document.createElement("div");
    aBubble.className = "chat-bubble assistant";
    const textDiv = document.createElement("div");
    textDiv.textContent = res.replied
      ? res.replyText
      : `[Silenciosa: ${res.pausedReason || "IA pausada"}]`;
    aBubble.appendChild(textDiv);

    if (res.modelUsed) {
      const metaDiv = document.createElement("div");
      metaDiv.style.fontSize = "0.73rem";
      metaDiv.style.opacity = "0.85";
      metaDiv.style.marginTop = "4px";
      metaDiv.textContent = res.usedFallback
        ? `Modelo: ${res.modelUsed} (fallback)`
        : `Modelo: ${res.modelUsed}`;
      aBubble.appendChild(metaDiv);
    }

    chatLog.appendChild(aBubble);
    chatLog.scrollTop = chatLog.scrollHeight;

    await refreshAgendaBundle();
    await loadConversas();
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
});

async function loadConversas() {
  try {
    const data = await apiFetch("/api/admin/conversas");
    const container = document.getElementById("conversas-list");
    container.innerHTML = "";
    const lista = data.conversas || [];
    const stats = data.estatisticas_modelos;

    if (stats && stats.total_respostas > 0) {
      const statsBox = document.createElement("div");
      statsBox.className = "summary-box";
      statsBox.style.fontSize = "0.83rem";
      statsBox.style.marginBottom = "10px";
      const modelosResumo = Object.entries(stats.por_modelo || {})
        .map(([mod, qtd]) => `${mod}: ${qtd}`)
        .join(" • ");
      statsBox.textContent = `Uso de modelos (${stats.total_respostas} respostas recentes, ${stats.total_fallback} em fallback): ${modelosResumo}`;
      container.appendChild(statsBox);
    }

    if (lista.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "Nenhuma conversa registrada ainda.";
      container.appendChild(empty);
      return;
    }

    for (const c of lista) {
      const card = document.createElement("div");
      card.className = "agenda-item";
      card.style.borderLeftColor = c.ia_ativa ? "var(--success)" : "var(--warning)";

      const left = document.createElement("div");
      const title = document.createElement("div");
      title.style.fontWeight = "700";
      title.textContent = `${c.cliente_nome || "Cliente"} (${formatPhoneBR(c.telefone)})`;
      left.appendChild(title);

      const lastMsg = c.historico?.[c.historico.length - 1];
      if (lastMsg) {
        const sub = document.createElement("div");
        sub.style.fontSize = "0.84rem";
        sub.style.color = "var(--text-muted)";
        sub.textContent = `Última (${lastMsg.role === "user" ? "Cliente" : "IA"}): ${lastMsg.text}`;
        left.appendChild(sub);
      }

      const lastAiMsg = [...(c.historico || [])]
        .reverse()
        .find((m) => m.role === "assistant" && m.modelo);
      if (lastAiMsg) {
        const modelBadge = document.createElement("span");
        modelBadge.className = lastAiMsg.fallback
          ? "badge badge-warning"
          : "badge badge-confirmado";
        modelBadge.style.marginTop = "5px";
        modelBadge.textContent = lastAiMsg.fallback
          ? `Fallback: ${lastAiMsg.modelo}`
          : `Modelo: ${lastAiMsg.modelo}`;
        left.appendChild(modelBadge);
      }

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = c.ia_ativa ? "btn btn-warning btn-sm" : "btn btn-success btn-sm";
      btn.textContent = c.ia_ativa ? "Pausar IA" : "Reativar IA";
      btn.addEventListener("click", () => toggleClientAi(c.telefone, !c.ia_ativa));

      card.appendChild(left);
      card.appendChild(btn);
      container.appendChild(card);
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

// ============================================================================
// ABA: TODOS OS AGENDAMENTOS
// ============================================================================

function populateTodosServiceFilter() {
  const sel = document.getElementById("todos-servico");
  if (!sel) return;
  const current = state.todosFiltros.servicoId || sel.value;
  sel.innerHTML = "";
  const optAll = document.createElement("option");
  optAll.value = "";
  optAll.textContent = "Todos os serviços";
  sel.appendChild(optAll);
  for (const s of state.servicos) {
    const opt = document.createElement("option");
    opt.value = String(s.id);
    opt.textContent = s.nome;
    if (String(s.id) === current) opt.selected = true;
    sel.appendChild(opt);
  }
}

const TODOS_STATUS_LABELS = {
  confirmado: "Confirmado",
  pendente: "Pendente",
  realizado: "Concluído",
  cancelado: "Cancelado",
};

function syncTodosFilterModalInputs() {
  document.getElementById("todos-data-inicio").value = state.todosFiltros.dataInicioBR || "";
  document.getElementById("todos-data-fim").value = state.todosFiltros.dataFimBR || "";
  populateTodosServiceFilter();
  document.getElementById("todos-servico").value = state.todosFiltros.servicoId || "";
  document.getElementById("todos-status").value = state.todosFiltros.status || "todos";
}

function renderTodosActiveFilterChips() {
  const box = document.getElementById("todos-active-filters");
  const btnAdv = document.getElementById("btn-todos-busca-avancada");
  if (!box) return;
  box.innerHTML = "";

  const f = state.todosFiltros;
  const chips = [];

  if (f.dataInicioBR) {
    chips.push({
      label: `De: ${f.dataInicioBR}`,
      onRemove: () => {
        f.dataInicioBR = "";
      },
    });
  }
  if (f.dataFimBR) {
    chips.push({
      label: `Até: ${f.dataFimBR}`,
      onRemove: () => {
        f.dataFimBR = "";
      },
    });
  }
  if (f.servicoId) {
    const srv = state.servicos.find((s) => String(s.id) === String(f.servicoId));
    chips.push({
      label: `Serviço: ${srv ? srv.nome : f.servicoId}`,
      onRemove: () => {
        f.servicoId = "";
      },
    });
  }
  if (f.status && f.status !== "todos") {
    chips.push({
      label: `Status: ${TODOS_STATUS_LABELS[f.status] || f.status}`,
      onRemove: () => {
        f.status = "todos";
      },
    });
  }

  if (btnAdv) {
    btnAdv.textContent =
      chips.length > 0 ? `Busca avançada (${chips.length})` : "Busca avançada";
  }

  if (chips.length === 0) {
    box.classList.add("hidden");
    return;
  }

  for (const ch of chips) {
    const span = document.createElement("span");
    span.className = "filter-chip";

    const text = document.createElement("span");
    text.textContent = ch.label;

    const btnRem = document.createElement("button");
    btnRem.type = "button";
    btnRem.className = "filter-chip-remove";
    btnRem.setAttribute("aria-label", `Remover filtro ${ch.label}`);
    btnRem.textContent = "×";
    btnRem.addEventListener("click", () => {
      ch.onRemove();
      syncTodosFilterModalInputs();
      renderTodosActiveFilterChips();
      loadTodosAgendamentos();
    });

    span.appendChild(text);
    span.appendChild(btnRem);
    box.appendChild(span);
  }
  box.classList.remove("hidden");
}

async function loadTodosAgendamentos() {
  const container = document.getElementById("todos-list");
  const countEl = document.getElementById("todos-count");
  if (!container) return;

  renderTodosActiveFilterChips();

  try {
    const params = new URLSearchParams();
    const diRaw = (state.todosFiltros.dataInicioBR || "").trim();
    const dfRaw = (state.todosFiltros.dataFimBR || "").trim();
    const di = diRaw ? parseDateBRToYMD(diRaw) : null;
    const df = dfRaw ? parseDateBRToYMD(dfRaw) : null;
    const cli = normalizePhoneSearchQuery(document.getElementById("todos-cliente").value);
    const srv = state.todosFiltros.servicoId || "";
    const st = state.todosFiltros.status || "todos";

    if (di) params.set("data_inicio", di);
    if (df) params.set("data_fim", df);
    if (cli) params.set("cliente", cli);
    if (srv) params.set("servico_id", srv);
    if (st) params.set("status", st);

    const data = await apiFetch(`/api/admin/agendamentos?${params.toString()}`);
    state.todosAgendamentos = data.agendamentos || [];
    countEl.textContent = `${state.todosAgendamentos.length} agendamento(s) encontrado(s).`;

    container.innerHTML = "";
    if (state.todosAgendamentos.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "Nenhum agendamento encontrado para os filtros informados.";
      container.appendChild(empty);
      return;
    }

    // Conta quantos procedimentos compartilham cada sessao_id para exibir selo claro
    const sessaoCounts = new Map();
    for (const ag of state.todosAgendamentos) {
      if (ag.sessao_id) {
        sessaoCounts.set(ag.sessao_id, (sessaoCounts.get(ag.sessao_id) || 0) + 1);
      }
    }

    for (const ag of state.todosAgendamentos) {
      const card = buildAppointmentCard(ag, {
        sessaoCount: ag.sessao_id ? sessaoCounts.get(ag.sessao_id) : 0,
      });
      card.classList.add("clickable-card");
      card.addEventListener("click", (ev) => {
        if (ev.target.closest("button") || ev.target.closest("a")) return;
        openAppointmentModal(ag);
      });
      container.appendChild(card);
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

const elModalTodosFiltros = document.getElementById("modal-todos-filtros");

document.getElementById("btn-todos-busca-avancada").addEventListener("click", () => {
  syncTodosFilterModalInputs();
  elModalTodosFiltros.classList.remove("hidden");
});

document.getElementById("btn-close-todos-filtros").addEventListener("click", () => {
  elModalTodosFiltros.classList.add("hidden");
});

document.getElementById("form-filtro-todos").addEventListener("submit", (e) => {
  e.preventDefault();
  const diRaw = document.getElementById("todos-data-inicio").value.trim();
  const dfRaw = document.getElementById("todos-data-fim").value.trim();
  const di = diRaw ? parseDateBRToYMD(diRaw) : null;
  const df = dfRaw ? parseDateBRToYMD(dfRaw) : null;
  if ((diRaw && !di) || (dfRaw && !df)) {
    showToast("Informe as datas do filtro no formato dd/mm/aaaa.", "error");
    return;
  }

  state.todosFiltros = {
    dataInicioBR: di ? formatDateBRFromYMD(di) : "",
    dataFimBR: df ? formatDateBRFromYMD(df) : "",
    servicoId: document.getElementById("todos-servico").value || "",
    status: document.getElementById("todos-status").value || "todos",
  };

  elModalTodosFiltros.classList.add("hidden");
  renderTodosActiveFilterChips();
  loadTodosAgendamentos();
});

document.getElementById("btn-todos-limpar").addEventListener("click", () => {
  state.todosFiltros = {
    dataInicioBR: "",
    dataFimBR: "",
    servicoId: "",
    status: "todos",
  };
  syncTodosFilterModalInputs();
  elModalTodosFiltros.classList.add("hidden");
  renderTodosActiveFilterChips();
  loadTodosAgendamentos();
});

let todosSearchTimer = null;
document.getElementById("todos-cliente").addEventListener("input", () => {
  clearTimeout(todosSearchTimer);
  todosSearchTimer = setTimeout(() => loadTodosAgendamentos(), 180);
});

// ============================================================================
// ABA: CLIENTES & FICHA DO CLIENTE
// ============================================================================

async function loadClientes(buscaOverride = null) {
  const container = document.getElementById("clientes-list");
  const countEl = document.getElementById("clientes-count");
  if (!container) return;

  try {
    const buscaRaw =
      buscaOverride !== null
        ? buscaOverride
        : document.getElementById("clientes-busca").value.trim();
    const busca = normalizePhoneSearchQuery(buscaRaw);
    const params = new URLSearchParams();
    if (busca) params.set("busca", busca);

    const data = await apiFetch(`/api/admin/clientes?${params.toString()}`);
    state.clientes = data.clientes || [];
    if (!busca) {
      state.allClientesCache = state.clientes;
    }
    countEl.textContent = `${state.clientes.length} cliente(s) cadastrado(s).`;

    container.innerHTML = "";
    if (state.clientes.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "Nenhum cliente encontrado.";
      container.appendChild(empty);
      return;
    }

    for (const c of state.clientes) {
      const card = document.createElement("div");
      card.className = "agenda-item clickable-card";
      if (c.bloqueado) card.style.borderLeftColor = "var(--danger)";

      const left = document.createElement("div");
      left.style.display = "flex";
      left.style.alignItems = "flex-start";
      left.style.gap = "12px";

      const avatar = document.createElement("div");
      avatar.className = "client-avatar sm";
      avatar.textContent = (c.nome || "C").trim().charAt(0).toUpperCase();

      const info = document.createElement("div");

      const titleRow = document.createElement("div");
      titleRow.style.display = "flex";
      titleRow.style.alignItems = "center";
      titleRow.style.gap = "8px";
      titleRow.style.flexWrap = "wrap";

      const title = document.createElement("div");
      title.style.fontWeight = "700";
      title.textContent = c.nome;
      titleRow.appendChild(title);

      if (c.bloqueado) {
        const blk = document.createElement("span");
        blk.className = "badge badge-blocked";
        blk.textContent = "Bloqueada";
        titleRow.appendChild(blk);
      }
      info.appendChild(titleRow);

      const telLine = document.createElement("div");
      telLine.style.fontSize = "0.86rem";
      telLine.style.color = "var(--text-muted)";
      const telSpan = document.createElement("span");
      telSpan.textContent = `Telefone: ${formatPhoneBR(c.telefone)}`;
      telLine.appendChild(telSpan);

      if (c.telefone && c.telefone !== "00000000000") {
        const sep = document.createElement("span");
        sep.textContent = " • ";
        telLine.appendChild(sep);

        const wa = document.createElement("a");
        wa.href = `https://wa.me/${whatsappDigits(c.telefone)}`;
        wa.target = "_blank";
        wa.rel = "noopener";
        wa.textContent = "WhatsApp";
        wa.addEventListener("click", (ev) => ev.stopPropagation());
        telLine.appendChild(wa);
      }
      info.appendChild(telLine);

      left.appendChild(avatar);
      left.appendChild(info);

      const actions = document.createElement("div");
      actions.className = "agenda-actions";
      const btnFicha = document.createElement("button");
      btnFicha.type = "button";
      btnFicha.className = "btn btn-outline btn-sm";
      btnFicha.textContent = "Abrir ficha";
      btnFicha.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openClienteFicha(c.id);
      });
      actions.appendChild(btnFicha);

      card.addEventListener("click", () => openClienteFicha(c.id));
      card.appendChild(left);
      card.appendChild(actions);
      container.appendChild(card);
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

let clientesSearchTimer = null;
document.getElementById("clientes-busca").addEventListener("input", async (e) => {
  const valor = e.target.value;
  await ensureAllClientesCache();
  renderClientAutocompleteDropdown(
    document.getElementById("clientes-busca-dropdown"),
    valor,
    (cli) => {
      document.getElementById("clientes-busca").value = cli.nome;
      loadClientes(cli.nome);
    }
  );
  clearTimeout(clientesSearchTimer);
  clientesSearchTimer = setTimeout(() => loadClientes(), 180);
});

const elModalCli = document.getElementById("modal-cliente");

async function openClienteFicha(clienteId, opts = {}) {
  try {
    const data = await apiFetch(`/api/admin/clientes/${clienteId}`);
    const c = data.cliente;
    state.fichaClienteAtual = c;

    document.getElementById("cli-ficha-avatar").textContent = (c.nome || "C")
      .trim()
      .charAt(0)
      .toUpperCase();
    document.getElementById("modal-cli-title").textContent = c.nome;

    const blkBadge = document.getElementById("cli-ficha-blocked-badge");
    if (c.bloqueado) blkBadge.classList.remove("hidden");
    else blkBadge.classList.add("hidden");

    const contactEl = document.getElementById("cli-ficha-contact");
    contactEl.innerHTML = "";
    const phoneTxt = document.createElement("span");
    phoneTxt.textContent = `Telefone: ${formatPhoneBR(c.telefone)}`;
    contactEl.appendChild(phoneTxt);
    if (c.telefone && c.telefone !== "00000000000") {
      const sep = document.createElement("span");
      sep.textContent = " • ";
      contactEl.appendChild(sep);
      const wa = document.createElement("a");
      wa.href = `https://wa.me/${whatsappDigits(c.telefone)}`;
      wa.target = "_blank";
      wa.rel = "noopener";
      wa.style.fontWeight = "600";
      wa.textContent = "Abrir no WhatsApp";
      contactEl.appendChild(wa);
    }

    const birthEl = document.getElementById("cli-ficha-birth");
    if (c.data_nascimento) {
      birthEl.textContent = `Data de nascimento: ${formatDateBRFromYMD(c.data_nascimento)}`;
      birthEl.classList.remove("hidden");
    } else {
      birthEl.textContent = "";
      birthEl.classList.add("hidden");
    }

    document.getElementById("cli-edit-id").value = String(c.id);
    document.getElementById("cli-edit-nome").value = c.nome;
    document.getElementById("cli-edit-telefone").value = c.telefone;
    document.getElementById("cli-edit-nascimento").value = c.data_nascimento
      ? formatDateBRFromYMD(c.data_nascimento)
      : "";
    document.getElementById("cli-anotacoes-texto").value = c.anotacoes || "";

    const blkLabel = document.getElementById("cli-bloquear-label");
    blkLabel.textContent = c.bloqueado ? "Desbloquear cliente" : "Bloquear cliente";

    // Reseta painéis expansíveis ao abrir outra cliente (mantém aberto se opts.keepPanels)
    const panelEdit = document.getElementById("cli-panel-edit");
    const panelNotas = document.getElementById("cli-panel-notas");
    if (!opts.keepPanels) {
      panelEdit.classList.add("hidden");
      panelNotas.classList.add("hidden");
      document.getElementById("btn-cli-toggle-edit").classList.remove("active");
      document.getElementById("btn-cli-toggle-notas").classList.remove("active");
    }

    const notaPreview = document.getElementById("cli-anotacao-preview");
    if (c.anotacoes && c.anotacoes.trim() && panelNotas.classList.contains("hidden")) {
      notaPreview.innerHTML = "";
      const st = document.createElement("strong");
      st.textContent = "Anotação: ";
      const sp = document.createElement("span");
      sp.textContent = c.anotacoes;
      notaPreview.appendChild(st);
      notaPreview.appendChild(sp);
      notaPreview.classList.remove("hidden");
    } else {
      notaPreview.classList.add("hidden");
    }

    const metricsBox = document.getElementById("cli-ficha-metrics");
    metricsBox.innerHTML = "";
    const tiles = [
      ["Total de atendimentos", String(c.total_atendimentos)],
      ["Total gasto", c.total_gasto_formatado],
      ["Último atendimento", c.ultimo_atendimento_br || "—"],
      ["Próximo agendamento", c.proximo_agendamento_br || "—"],
    ];
    for (const [k, v] of tiles) {
      const tile = document.createElement("div");
      tile.className = "client-kpi-tile";
      const lbl = document.createElement("div");
      lbl.className = "lbl";
      lbl.textContent = k;
      const val = document.createElement("div");
      val.className = "val";
      if (k === "Total gasto") val.style.color = "var(--primary)";
      val.textContent = v;
      tile.appendChild(lbl);
      tile.appendChild(val);
      metricsBox.appendChild(tile);
    }

    const histBox = document.getElementById("cli-ficha-historico");
    histBox.innerHTML = "";
    const historico = data.historico || [];
    if (historico.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "Nenhum agendamento registrado para esta cliente.";
      histBox.appendChild(empty);
    } else {
      const sessaoCounts = new Map();
      for (const ag of historico) {
        if (ag.sessao_id) {
          sessaoCounts.set(ag.sessao_id, (sessaoCounts.get(ag.sessao_id) || 0) + 1);
        }
      }
      for (const ag of historico) {
        const card = buildAppointmentCard(ag, {
          sessaoCount: ag.sessao_id ? sessaoCounts.get(ag.sessao_id) : 0,
        });
        card.classList.add("clickable-card");
        card.addEventListener("click", (ev) => {
          if (ev.target.closest("button") || ev.target.closest("a")) return;
          openAppointmentModal(ag);
        });
        histBox.appendChild(card);
      }
    }

    elModalCli.classList.remove("hidden");
  } catch (err) {
    showToast(err.message, "error");
  }
}

function closeAllModals() {
  document.querySelectorAll(".modal-backdrop").forEach((m) => {
    m.classList.add("hidden");
  });
}

document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) {
      backdrop.classList.add("hidden");
    }
  });
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    closeAllModals();
  }
});

document.getElementById("btn-close-cli-modal").addEventListener("click", (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  document.getElementById("modal-cliente").classList.add("hidden");
});

document.getElementById("btn-cli-toggle-edit").addEventListener("click", () => {
  const panelEdit = document.getElementById("cli-panel-edit");
  const btn = document.getElementById("btn-cli-toggle-edit");
  const willShow = panelEdit.classList.contains("hidden");
  panelEdit.classList.toggle("hidden", !willShow);
  btn.classList.toggle("active", willShow);
  if (willShow) {
    document.getElementById("cli-panel-notas").classList.add("hidden");
    document.getElementById("btn-cli-toggle-notas").classList.remove("active");
    document.getElementById("cli-edit-nome").focus();
  }
});

document.getElementById("btn-cli-toggle-notas").addEventListener("click", () => {
  const panelNotas = document.getElementById("cli-panel-notas");
  const btn = document.getElementById("btn-cli-toggle-notas");
  const willShow = panelNotas.classList.contains("hidden");
  panelNotas.classList.toggle("hidden", !willShow);
  btn.classList.toggle("active", willShow);
  if (willShow) {
    document.getElementById("cli-panel-edit").classList.add("hidden");
    document.getElementById("btn-cli-toggle-edit").classList.remove("active");
    document.getElementById("cli-anotacao-preview").classList.add("hidden");
    document.getElementById("cli-anotacoes-texto").focus();
  } else if (state.fichaClienteAtual?.anotacoes?.trim()) {
    document.getElementById("cli-anotacao-preview").classList.remove("hidden");
  }
});

document.getElementById("btn-cli-ver-hist").addEventListener("click", () => {
  const el = document.getElementById("cli-historico-heading");
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
});

document.getElementById("btn-cli-toggle-bloquear").addEventListener("click", async () => {
  const c = state.fichaClienteAtual;
  if (!c) return;
  const vaiBloquear = !c.bloqueado;
  const msgConfirm = vaiBloquear
    ? `Deseja bloquear ${c.nome}? Ela não poderá fazer novos agendamentos pela página pública nem pelo WhatsApp até ser desbloqueada.`
    : `Deseja desbloquear ${c.nome} para permitir novos agendamentos?`;
  if (!window.confirm(msgConfirm)) return;

  try {
    await apiFetch(`/api/admin/clientes/${c.id}`, {
      method: "PATCH",
      body: JSON.stringify({ bloqueado: vaiBloquear }),
    });
    showToast(vaiBloquear ? "Cliente bloqueada." : "Cliente desbloqueada.");
    await openClienteFicha(c.id);
    await refreshActiveViews();
  } catch (err) {
    showToast(err.message, "error");
  }
});

document.getElementById("form-editar-cliente").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = Number(document.getElementById("cli-edit-id").value);
  const nome = document.getElementById("cli-edit-nome").value.trim();
  const telefone = document.getElementById("cli-edit-telefone").value.trim();
  const dataNascRaw = document.getElementById("cli-edit-nascimento").value.trim();
  const dataNasc = dataNascRaw ? parseDateBRToYMD(dataNascRaw) : null;
  if (dataNascRaw && !dataNasc) {
    showToast("Informe a data de nascimento no formato dd/mm/aaaa.", "error");
    return;
  }
  try {
    await apiFetch(`/api/admin/clientes/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ nome, telefone, data_nascimento: dataNasc }),
    });
    showToast("Dados da cliente atualizados!");
    await openClienteFicha(id);
    await refreshActiveViews();
  } catch (err) {
    showToast(err.message, "error");
  }
});

document.getElementById("form-anotacoes-cliente").addEventListener("submit", async (e) => {
  e.preventDefault();
  const c = state.fichaClienteAtual;
  if (!c) return;
  const anotacoes = document.getElementById("cli-anotacoes-texto").value.trim();
  try {
    await apiFetch(`/api/admin/clientes/${c.id}`, {
      method: "PATCH",
      body: JSON.stringify({ anotacoes }),
    });
    showToast("Anotação salva na ficha da cliente!");
    await openClienteFicha(c.id);
    await refreshActiveViews();
  } catch (err) {
    showToast(err.message, "error");
  }
});

document.getElementById("btn-cli-novo-ag").addEventListener("click", () => {
  if (!state.fichaClienteAtual) return;
  elModalCli.classList.add("hidden");
  openAppointmentModal(null, {
    cliente_nome: state.fichaClienteAtual.nome,
    cliente_telefone: state.fichaClienteAtual.telefone,
  });
});

document.getElementById("btn-cli-recorrente").addEventListener("click", () => {
  if (!state.fichaClienteAtual) return;
  elModalCli.classList.add("hidden");
  openAppointmentModal(null, {
    cliente_nome: state.fichaClienteAtual.nome,
    cliente_telefone: state.fichaClienteAtual.telefone,
    recorrente: true,
  });
});

// ============================================================================
// MODAL: PAGAMENTO (CONCLUIR ATENDIMENTO)
// ============================================================================

const elModalPag = document.getElementById("modal-pagamento");

function selectPaymentMethodButton(forma) {
  document.getElementById("pag-forma-valor").value = forma;
  document.querySelectorAll("#pag-formas-grid .pay-method-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-forma") === forma);
  });
}

document.querySelectorAll("#pag-formas-grid .pay-method-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    selectPaymentMethodButton(btn.getAttribute("data-forma") || "Pix");
  });
});

function openPaymentModal(ag) {
  document.getElementById("pag-agendamento-id").value = String(ag.id);
  const jaConcluido = ag.status === "concluido";
  document.getElementById("modal-pag-title").textContent = jaConcluido
    ? "Registrar Pagamento"
    : "Concluir Atendimento & Pagamento";
  document.getElementById("btn-pag-salvar").textContent = jaConcluido
    ? "Salvar pagamento"
    : "Salvar pagamento e concluir";

  const resumo = document.getElementById("pag-resumo");
  resumo.innerHTML = "";
  const linhas = [
    ["Cliente", ag.cliente_nome],
    ["Serviço", ag.servico_nome || "Serviço"],
    ["Data e hora", `${ag.data_br} • ${ag.horario} – ${ag.horario_fim}`],
    ["Valor do serviço", ag.preco_formatado || formatBRL(ag.preco_centavos || 0)],
  ];
  for (const [k, v] of linhas) {
    const r = document.createElement("div");
    r.className = "summary-row";
    const s1 = document.createElement("span");
    s1.style.color = "var(--text-muted)";
    s1.textContent = k;
    const s2 = document.createElement("strong");
    s2.textContent = v;
    r.appendChild(s1);
    r.appendChild(s2);
    resumo.appendChild(r);
  }

  const formaInicial = ag.forma_pagamento || "Pix";
  selectPaymentMethodButton(formaInicial);

  const centavosIniciais =
    ag.valor_pago_centavos !== null && ag.valor_pago_centavos !== undefined
      ? ag.valor_pago_centavos
      : ag.preco_centavos || 0;
  document.getElementById("pag-valor").value = (centavosIniciais / 100).toFixed(2);
  document.getElementById("pag-observacao").value = ag.pagamento_observacao || "";

  elModalPag.classList.remove("hidden");
}

document.getElementById("btn-close-pag-modal").addEventListener("click", () => {
  elModalPag.classList.add("hidden");
});

document.getElementById("form-modal-pagamento").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = Number(document.getElementById("pag-agendamento-id").value);
  const forma = document.getElementById("pag-forma-valor").value || "Pix";
  const valorReais = Number(document.getElementById("pag-valor").value);
  const observacao = document.getElementById("pag-observacao").value.trim();

  if (Number.isNaN(valorReais) || valorReais < 0) {
    showToast("Informe um valor válido.", "error");
    return;
  }

  try {
    await apiFetch(`/api/admin/agendamentos/${id}/pagamento`, {
      method: "POST",
      body: JSON.stringify({
        forma_pagamento: forma,
        valor_pago_centavos: Math.round(valorReais * 100),
        observacao,
      }),
    });
    elModalPag.classList.add("hidden");
    showToast(`Atendimento concluído! Pagamento registrado (${forma}).`);
    await refreshActiveViews();
  } catch (err) {
    showToast(err.message, "error");
  }
});

// ============================================================================
// ABA: FINANCEIRO BÁSICO & MODAL DE LANÇAMENTO
// ============================================================================

function getCurrentMonthBoundsYMD() {
  const hoje = todaySaoPauloYMD();
  const [y, m] = hoje.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    inicio: `${y}-${String(m).padStart(2, "0")}-01`,
    fim: `${y}-${String(m).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`,
  };
}

function createFinSvgIcon(kind) {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  if (kind === "edit") {
    const p1 = document.createElementNS(svgNS, "path");
    p1.setAttribute("d", "M12 20h9");
    const p2 = document.createElementNS(svgNS, "path");
    p2.setAttribute("d", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z");
    svg.appendChild(p1);
    svg.appendChild(p2);
  } else {
    const p1 = document.createElementNS(svgNS, "path");
    p1.setAttribute("d", "M3 6h18");
    const p2 = document.createElementNS(svgNS, "path");
    p2.setAttribute("d", "M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2");
    const p3 = document.createElementNS(svgNS, "path");
    p3.setAttribute("d", "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6");
    svg.appendChild(p1);
    svg.appendChild(p2);
    svg.appendChild(p3);
  }
  return svg;
}

function getFinanceiroPeriodBoundsYMD(modo) {
  const hoje = todaySaoPauloYMD();
  const [y, m, d] = hoje.split("-").map(Number);
  if (modo === "dia") {
    return { inicio: hoje, fim: hoje };
  }
  if (modo === "semana") {
    const wd = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
    const diffToMon = wd === 0 ? -6 : 1 - wd;
    const inicio = addDaysYMD(hoje, diffToMon);
    const fim = addDaysYMD(inicio, 6);
    return { inicio, fim };
  }
  if (modo === "ano") {
    return { inicio: `${y}-01-01`, fim: `${y}-12-31` };
  }
  return getCurrentMonthBoundsYMD();
}

function setFinanceiroModoButtons(modoAtivo) {
  state.finModoPeriodo = modoAtivo;
  document.querySelectorAll("#fin-periodo-presets .fin-period-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-fin-modo") === modoAtivo);
  });
}

document.querySelectorAll("#fin-periodo-presets .fin-period-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const modo = btn.getAttribute("data-fin-modo") || "mes";
    setFinanceiroModoButtons(modo);
    state.finServicoFiltroKey = null;
    loadFinanceiro();
  });
});


const FIN_FORMAS_PADRAO = [
  "Pix",
  "Dinheiro",
  "Cartão de crédito",
  "Cartão de débito",
  "Transferência",
  "Sem pagamento",
];

function filterLancamentosPorGrupo(itens, grupo) {
  if (grupo === "entrada") {
    return itens.filter((l) => l.tipo === "receita" && Boolean(l.pago));
  }
  if (grupo === "aguardando") {
    return itens.filter((l) => l.tipo === "receita" && !l.pago);
  }
  return itens.filter((l) => l.tipo === "despesa");
}

function renderFinanceiroTrioCards(itens) {
  const entradas = filterLancamentosPorGrupo(itens, "entrada");
  const aguardando = filterLancamentosPorGrupo(itens, "aguardando");
  const saidas = filterLancamentosPorGrupo(itens, "saidas");

  const sumCentavos = (arr) => arr.reduce((acc, l) => acc + Number(l.valor_centavos || 0), 0);

  document.getElementById("fin-qtd-entrada").textContent = String(entradas.length);
  document.getElementById("fin-val-entrada").textContent = formatBRL(sumCentavos(entradas));

  document.getElementById("fin-qtd-aguardando").textContent = String(aguardando.length);
  document.getElementById("fin-val-aguardando").textContent = formatBRL(sumCentavos(aguardando));

  document.getElementById("fin-qtd-saidas").textContent = String(saidas.length);
  document.getElementById("fin-val-saidas").textContent = formatBRL(sumCentavos(saidas));
}

function openFinanceiroDetalheModal(grupo) {
  const modal = document.getElementById("modal-fin-detalhe");
  const tituloEl = document.getElementById("fin-detalhe-titulo");
  const subEl = document.getElementById("fin-detalhe-subtitulo");
  const extraEl = document.getElementById("fin-detalhe-extra");
  const listaEl = document.getElementById("fin-detalhe-lista");
  const totalEl = document.getElementById("fin-detalhe-total");

  const titulos = {
    entrada: "Entrada — Por forma de pagamento",
    aguardando: "Aguardando — Por forma de pagamento",
    saidas: "Saídas — Por forma de pagamento",
  };
  tituloEl.textContent = titulos[grupo] || "Detalhamento";
  subEl.textContent = state.finPeriodoLabel || "";

  const itensGrupo = filterLancamentosPorGrupo(state.finLancamentos || [], grupo);

  if (grupo === "saidas") {
    const pagas = itensGrupo.filter((l) => Boolean(l.pago));
    const aPagar = itensGrupo.filter((l) => !l.pago);
    const somaPagas = pagas.reduce((acc, l) => acc + Number(l.valor_centavos || 0), 0);
    const somaAPagar = aPagar.reduce((acc, l) => acc + Number(l.valor_centavos || 0), 0);
    extraEl.innerHTML = "";
    const s1 = document.createElement("span");
    s1.textContent = `Pagas (${pagas.length}): ${formatBRL(somaPagas)}`;
    const s2 = document.createElement("span");
    s2.textContent = `A pagar (${aPagar.length}): ${formatBRL(somaAPagar)}`;
    extraEl.appendChild(s1);
    extraEl.appendChild(s2);
    extraEl.classList.remove("hidden");
  } else {
    extraEl.classList.add("hidden");
  }

  const mapa = new Map();
  for (const forma of FIN_FORMAS_PADRAO) {
    mapa.set(forma, { forma, qtd: 0, totalCentavos: 0 });
  }

  for (const l of itensGrupo) {
    const formaKey =
      l.forma_pagamento && l.forma_pagamento.trim()
        ? l.forma_pagamento.trim()
        : "Sem pagamento";
    if (!mapa.has(formaKey)) {
      mapa.set(formaKey, { forma: formaKey, qtd: 0, totalCentavos: 0 });
    }
    const item = mapa.get(formaKey);
    item.qtd += 1;
    item.totalCentavos += Number(l.valor_centavos || 0);
  }

  listaEl.innerHTML = "";
  let totalGrupoCentavos = 0;
  for (const entry of mapa.values()) {
    totalGrupoCentavos += entry.totalCentavos;
    const row = document.createElement("div");
    row.className = `fin-detalhe-row${entry.qtd === 0 ? " vazio" : ""}`;

    const left = document.createElement("div");
    const nameEl = document.createElement("div");
    nameEl.className = "fin-detalhe-forma";
    nameEl.textContent = entry.forma;
    const qtdEl = document.createElement("div");
    qtdEl.className = "fin-detalhe-qtd";
    qtdEl.textContent = `${entry.qtd} lançamento(s)`;
    left.appendChild(nameEl);
    left.appendChild(qtdEl);

    const valEl = document.createElement("div");
    valEl.className = "fin-detalhe-val";
    valEl.textContent = formatBRL(entry.totalCentavos);

    row.appendChild(left);
    row.appendChild(valEl);
    listaEl.appendChild(row);
  }

  totalEl.innerHTML = "";
  const lblTot = document.createElement("span");
  lblTot.textContent = `Total (${itensGrupo.length} lançamento(s))`;
  const valTot = document.createElement("span");
  valTot.textContent = formatBRL(totalGrupoCentavos);
  totalEl.appendChild(lblTot);
  totalEl.appendChild(valTot);

  modal.classList.remove("hidden");
}

["fin-card-entrada", "fin-card-aguardando", "fin-card-saidas"].forEach((id) => {
  const btn = document.getElementById(id);
  if (btn) {
    btn.addEventListener("click", () => {
      openFinanceiroDetalheModal(btn.getAttribute("data-grupo") || "entrada");
    });
  }
});

document.getElementById("btn-close-fin-detalhe").addEventListener("click", () => {
  document.getElementById("modal-fin-detalhe").classList.add("hidden");
});

function getLancamentoServicoKey(l) {
  if (!l || l.tipo !== "receita" || !l.servico_nome) return null;
  return l.servico_id ? `id:${l.servico_id}` : `nome:${l.servico_nome}`;
}

function getLancamentoTituloLimpo(l) {
  if (l.servico_nome && l.servico_nome.trim()) {
    return l.servico_nome.trim();
  }
  const desc = String(l.descricao || "").trim();
  if (l.cliente_nome && l.cliente_nome.trim()) {
    const sufixo1 = ` — ${l.cliente_nome.trim()}`;
    const sufixo2 = ` - ${l.cliente_nome.trim()}`;
    if (desc.endsWith(sufixo1)) return desc.slice(0, -sufixo1.length).trim();
    if (desc.endsWith(sufixo2)) return desc.slice(0, -sufixo2.length).trim();
  }
  return desc;
}

function renderFinanceiroPorServico(porServico) {
  const section = document.getElementById("fin-por-servico-section");
  const list = document.getElementById("fin-por-servico-list");
  const btnClear = document.getElementById("btn-fin-limpar-servico");
  const toggleLabel = document.getElementById("fin-por-servico-toggle-label");
  if (!section || !list) return;

  list.innerHTML = "";
  if (!porServico || porServico.length === 0) {
    section.classList.add("hidden");
    state.finServicoFiltroKey = null;
    return;
  }

  section.classList.remove("hidden");
  if (btnClear) {
    btnClear.classList.toggle("hidden", !state.finServicoFiltroKey);
  }
  if (toggleLabel) {
    toggleLabel.textContent = `${porServico.length} serviço(s)`;
  }

  for (const srv of porServico) {
    const key = srv.servico_id ? `id:${srv.servico_id}` : `nome:${srv.servico_nome}`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `fin-srv-row${state.finServicoFiltroKey === key ? " active" : ""}`;
    btn.setAttribute("data-servico-key", key);

    const nameEl = document.createElement("span");
    nameEl.className = "fin-srv-name";
    nameEl.textContent = srv.servico_nome;

    const right = document.createElement("span");
    right.className = "fin-srv-right";

    const qtyEl = document.createElement("span");
    qtyEl.className = "fin-srv-qty";
    qtyEl.textContent = `${srv.quantidade}x`;

    const totalEl = document.createElement("span");
    totalEl.className = "fin-srv-total";
    totalEl.textContent = srv.valor_total_formatado || formatBRL(srv.valor_total_centavos);

    right.appendChild(qtyEl);
    right.appendChild(totalEl);

    btn.appendChild(nameEl);
    btn.appendChild(right);

    btn.addEventListener("click", () => {
      state.finServicoFiltroKey = state.finServicoFiltroKey === key ? null : key;
      renderFinanceiroPorServico(state.finPorServico);
      renderFinanceiroLancamentosList();
    });

    list.appendChild(btn);
  }
}

document.getElementById("btn-fin-ver-servico").addEventListener("click", () => {
  const list = document.getElementById("fin-por-servico-list");
  const btn = document.getElementById("btn-fin-ver-servico");
  const abrir = list.classList.contains("hidden");
  list.classList.toggle("hidden", !abrir);
  btn.classList.toggle("open", abrir);
  btn.setAttribute("aria-expanded", abrir ? "true" : "false");
});

document.getElementById("btn-fin-limpar-servico").addEventListener("click", () => {
  state.finServicoFiltroKey = null;
  renderFinanceiroPorServico(state.finPorServico);
  renderFinanceiroLancamentosList();
});

function renderFinanceiroLancamentosList() {
  const listEl = document.getElementById("fin-list");
  const countEl = document.getElementById("fin-count");
  if (!listEl) return;

  const todos = state.finLancamentos || [];
  const filtrados = state.finServicoFiltroKey
    ? todos.filter((l) => getLancamentoServicoKey(l) === state.finServicoFiltroKey)
    : todos;

  const periodoLabel = state.finPeriodoLabel || "";
  if (state.finServicoFiltroKey) {
    const srvAtivo = (state.finPorServico || []).find((s) => {
      const k = s.servico_id ? `id:${s.servico_id}` : `nome:${s.servico_nome}`;
      return k === state.finServicoFiltroKey;
    });
    countEl.textContent = `${filtrados.length} lançamento(s) de "${srvAtivo?.servico_nome || "serviço"}".`;
  } else {
    countEl.textContent = `${filtrados.length} lançamento(s).`;
  }

  listEl.innerHTML = "";
  if (filtrados.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "Nenhum lançamento financeiro neste período.";
    listEl.appendChild(empty);
    return;
  }

  for (const l of filtrados) {
    const row = document.createElement("div");
    row.className = `fin-item-compact tipo-${l.tipo}`;

    // Linha 1: só o nome do serviço (ou descrição manual) em negrito à esquerda, valor à direita
    const topLine = document.createElement("div");
    topLine.className = "fin-row-top";

    const desc = document.createElement("div");
    desc.className = "fin-desc";
    desc.textContent = getLancamentoTituloLimpo(l);

    const valEl = document.createElement("div");
    valEl.className = `fin-valor ${l.tipo}`;
    valEl.textContent = `${l.tipo === "despesa" ? "− " : "+ "}${l.valor_formatado}`;

    topLine.appendChild(desc);
    topLine.appendChild(valEl);

    // Linha 2: numa só linha -> data • nome da cliente • forma de pagamento • status Pago (sem repetir nome nem serviço)
    const bottomLine = document.createElement("div");
    bottomLine.className = "fin-row-bottom";

    const metaGroup = document.createElement("div");
    metaGroup.className = "fin-meta-group";

    const metaParts = [l.data_br];
    if (l.cliente_nome && l.cliente_nome.trim()) {
      metaParts.push(l.cliente_nome.trim());
    }
    if (l.forma_pagamento && l.forma_pagamento.trim()) {
      metaParts.push(l.forma_pagamento.trim());
    }
    metaParts.push(l.pago ? "Pago" : "Aguardando");

    const metaText = document.createElement("span");
    metaText.className = "fin-meta-text";
    metaText.textContent = metaParts.join(" • ");
    metaGroup.appendChild(metaText);

    bottomLine.appendChild(metaGroup);

    if (!l.agendamento_id) {
      const actions = document.createElement("div");
      actions.className = "fin-row-actions";

      const btnEdit = document.createElement("button");
      btnEdit.type = "button";
      btnEdit.className = "fin-icon-btn";
      btnEdit.title = "Editar";
      btnEdit.setAttribute("aria-label", "Editar");
      btnEdit.appendChild(createFinSvgIcon("edit"));
      btnEdit.addEventListener("click", () => openLancamentoModal(l));
      actions.appendChild(btnEdit);

      const btnDel = document.createElement("button");
      btnDel.type = "button";
      btnDel.className = "fin-icon-btn danger";
      btnDel.title = "Excluir";
      btnDel.setAttribute("aria-label", "Excluir");
      btnDel.appendChild(createFinSvgIcon("delete"));
      btnDel.addEventListener("click", async () => {
        if (!window.confirm(`Excluir o lançamento "${l.descricao}"?`)) return;
        try {
          await apiFetch(`/api/admin/financeiro/${l.id}`, { method: "DELETE" });
          showToast("Lançamento excluído.");
          await loadFinanceiro();
        } catch (err) {
          showToast(err.message, "error");
        }
      });
      actions.appendChild(btnDel);

      bottomLine.appendChild(actions);
    }

    row.appendChild(topLine);
    row.appendChild(bottomLine);
    listEl.appendChild(row);
  }
}

async function loadFinanceiro() {
  const listEl = document.getElementById("fin-list");
  if (!listEl) return;

  // Única forma de escolher o período: seletor Dia / Semana / Mês / Ano
  const modo = state.finModoPeriodo || "mes";
  const bounds = getFinanceiroPeriodBoundsYMD(modo);
  const di = bounds.inicio;
  const df = bounds.fim;

  try {
    const params = new URLSearchParams({ data_inicio: di, data_fim: df });
    const data = await apiFetch(`/api/admin/financeiro?${params.toString()}`);

    state.finPeriodoLabel = `Período: ${formatDateBRFromYMD(data.data_inicio)} a ${formatDateBRFromYMD(data.data_fim)}`;

    const itens = data.lancamentos || [];
    state.finLancamentos = itens;
    state.finPorServico = data.por_servico || [];

    // Se o serviço filtrado não existir mais neste período, limpa o filtro de serviço
    if (
      state.finServicoFiltroKey &&
      !state.finPorServico.some((s) => {
        const k = s.servico_id ? `id:${s.servico_id}` : `nome:${s.servico_nome}`;
        return k === state.finServicoFiltroKey;
      })
    ) {
      state.finServicoFiltroKey = null;
    }

    renderFinanceiroTrioCards(itens);
    renderFinanceiroPorServico(state.finPorServico);
    renderFinanceiroLancamentosList();
  } catch (err) {
    showToast(err.message, "error");
  }
}


const elModalLanc = document.getElementById("modal-lancamento");

function setLancamentoTipo(tipo) {
  document.getElementById("lanc-tipo").value = tipo;
  const btnRec = document.getElementById("btn-lanc-tipo-receita");
  const btnDesp = document.getElementById("btn-lanc-tipo-despesa");
  btnRec.className = tipo === "receita" ? "tipo-toggle-btn active-receita" : "tipo-toggle-btn";
  btnDesp.className = tipo === "despesa" ? "tipo-toggle-btn active-despesa" : "tipo-toggle-btn";
}

document.getElementById("btn-lanc-tipo-receita").addEventListener("click", () => setLancamentoTipo("receita"));
document.getElementById("btn-lanc-tipo-despesa").addEventListener("click", () => setLancamentoTipo("despesa"));

function openLancamentoModal(lanc = null) {
  if (lanc) {
    document.getElementById("modal-lanc-title").textContent = "Editar Lançamento";
    document.getElementById("lanc-id").value = String(lanc.id);
    setLancamentoTipo(lanc.tipo);
    document.getElementById("lanc-descricao").value = lanc.descricao;
    document.getElementById("lanc-valor").value = (lanc.valor_centavos / 100).toFixed(2);
    document.getElementById("lanc-data").value = formatDateBRFromYMD(lanc.data);
    document.getElementById("lanc-forma").value = lanc.forma_pagamento || "";
    document.getElementById("lanc-pago").checked = Boolean(lanc.pago);
    document.getElementById("lanc-observacao").value = lanc.observacao || "";
  } else {
    document.getElementById("modal-lanc-title").textContent = "Novo Lançamento";
    document.getElementById("lanc-id").value = "";
    setLancamentoTipo("despesa");
    document.getElementById("lanc-descricao").value = "";
    document.getElementById("lanc-valor").value = "";
    document.getElementById("lanc-data").value = formatDateBRFromYMD(todaySaoPauloYMD());
    document.getElementById("lanc-forma").value = "";
    document.getElementById("lanc-pago").checked = true;
    document.getElementById("lanc-observacao").value = "";
  }
  elModalLanc.classList.remove("hidden");
}

document.getElementById("btn-novo-lancamento").addEventListener("click", () => openLancamentoModal(null));
document.getElementById("btn-close-lanc-modal").addEventListener("click", () => {
  elModalLanc.classList.add("hidden");
});

document.getElementById("form-modal-lancamento").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("lanc-id").value;
  const valorReais = Number(document.getElementById("lanc-valor").value);
  const lancDataYmd = parseDateBRToYMD(document.getElementById("lanc-data").value);
  if (!lancDataYmd) {
    showToast("Informe a data do lançamento no formato dd/mm/aaaa.", "error");
    return;
  }
  const payload = {
    tipo: document.getElementById("lanc-tipo").value,
    descricao: document.getElementById("lanc-descricao").value.trim(),
    valor_centavos: Math.round(valorReais * 100),
    data: lancDataYmd,
    pago: document.getElementById("lanc-pago").checked,
    forma_pagamento: document.getElementById("lanc-forma").value || null,
    observacao: document.getElementById("lanc-observacao").value.trim(),
  };

  try {
    if (id) {
      await apiFetch(`/api/admin/financeiro/${id}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      showToast("Lançamento atualizado!");
    } else {
      await apiFetch("/api/admin/financeiro", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("Lançamento salvo no Financeiro!");
    }
    elModalLanc.classList.add("hidden");
    await loadFinanceiro();
  } catch (err) {
    showToast(err.message, "error");
  }
});

if (state.password) {
  enterAdmin();
}
