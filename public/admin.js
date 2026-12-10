const DIAS_NOMES = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
const STORAGE_KEY = "espaco_romero_admin_pwd";

const state = {
  password: sessionStorage.getItem(STORAGE_KEY) || "",
  modo: "dia", // "dia" | "semana"
  dataRef: "",
  configuracoes: null,
  servicos: [],
  agendamentos: [],
  bloqueios: [],
  conversasPausadas: [],
  conversas: [],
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
  const reais = (Number(centavos || 0) / 100).toFixed(2).replace(".", ",");
  return `R$ ${reais}`;
}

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
    throw new Error(data.erro || `Erro HTTP ${res.status}`);
  }
  return data;
}

function logout() {
  state.password = "";
  sessionStorage.removeItem(STORAGE_KEY);
  elAdminApp.classList.add("hidden");
  elBtnLogout.classList.add("hidden");
  elLoginView.classList.remove("hidden");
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

  if (!state.dataRef) {
    state.dataRef = todaySaoPauloYMD();
  }
  document.getElementById("agenda-date").value = state.dataRef;
  document.getElementById("bl-data").value = state.dataRef;

  await refreshAgendaBundle();
}

// Abas
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
    btn.classList.add("active");
    const tabId = btn.getAttribute("data-tab");
    document.getElementById(tabId).classList.remove("hidden");

    if (tabId === "tab-bloqueios") await loadAllBloqueios();
    if (tabId === "tab-assistente") await loadConversas();
  });
});

async function refreshAgendaBundle() {
  try {
    const params = new URLSearchParams({
      data: state.dataRef,
      modo: state.modo,
    });
    const data = await apiFetch(`/api/admin/agenda?${params.toString()}`);

    state.configuracoes = data.configuracoes;
    state.servicos = data.servicos;
    state.agendamentos = data.agendamentos;
    state.bloqueios = data.bloqueios;
    state.conversasPausadas = data.conversas_pausadas || [];

    renderAiGlobalBar();
    renderPausedClientsAlert();
    renderAgenda(data);
    renderConfigForms();
    renderAdminServices();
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

  if (!state.conversasPausadas || state.conversasPausadas.length === 0) {
    box.classList.add("hidden");
    return;
  }

  box.classList.remove("hidden");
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
    strong.textContent = c.cliente_nome || c.telefone;
    info.appendChild(strong);
    const spanMotivo = document.createElement("span");
    spanMotivo.textContent = ` (${c.telefone}) — ${c.motivo_pausa || "Aguardando atendimento humano"}`;
    info.appendChild(spanMotivo);

    const actions = document.createElement("div");
    actions.style.display = "flex";
    actions.style.gap = "6px";

    const waLink = document.createElement("a");
    waLink.href = `https://wa.me/${c.telefone}`;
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

// Controles da Agenda
document.getElementById("btn-modo-dia").addEventListener("click", () => {
  state.modo = "dia";
  document.getElementById("btn-modo-dia").className = "btn btn-primary btn-sm";
  document.getElementById("btn-modo-semana").className = "btn btn-outline btn-sm";
  refreshAgendaBundle();
});

document.getElementById("btn-modo-semana").addEventListener("click", () => {
  state.modo = "semana";
  document.getElementById("btn-modo-semana").className = "btn btn-primary btn-sm";
  document.getElementById("btn-modo-dia").className = "btn btn-outline btn-sm";
  refreshAgendaBundle();
});

document.getElementById("btn-prev-date").addEventListener("click", () => {
  state.dataRef = addDaysYMD(state.dataRef, state.modo === "semana" ? -7 : -1);
  document.getElementById("agenda-date").value = state.dataRef;
  refreshAgendaBundle();
});

document.getElementById("btn-next-date").addEventListener("click", () => {
  state.dataRef = addDaysYMD(state.dataRef, state.modo === "semana" ? 7 : 1);
  document.getElementById("agenda-date").value = state.dataRef;
  refreshAgendaBundle();
});

document.getElementById("btn-today").addEventListener("click", () => {
  state.dataRef = todaySaoPauloYMD();
  document.getElementById("agenda-date").value = state.dataRef;
  refreshAgendaBundle();
});

document.getElementById("agenda-date").addEventListener("change", (e) => {
  if (!e.target.value) return;
  state.dataRef = e.target.value;
  refreshAgendaBundle();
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

function renderAgenda(bundle) {
  const label = document.getElementById("agenda-period-label");
  if (bundle.modo === "dia") {
    label.textContent = `Agenda de ${formatDateBRFromYMD(bundle.data_inicio)}`;
  } else {
    label.textContent = `Semana de ${formatDateBRFromYMD(bundle.data_inicio)} até ${formatDateBRFromYMD(bundle.data_fim)}`;
  }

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
      const [y, m, d] = dayYMD.split("-").map(Number);
      const wd = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
      const hdr = document.createElement("div");
      hdr.className = "day-group-header";
      hdr.textContent = `${DIAS_NOMES[wd]} — ${formatDateBRFromYMD(dayYMD)}`;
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

    for (const ag of ags) {
      container.appendChild(buildAppointmentCard(ag));
    }
  }

  if (totalItems === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "Nenhum agendamento ou bloqueio neste período.";
    container.appendChild(empty);
  }
}

function buildAppointmentCard(ag) {
  const card = document.createElement("div");
  card.className = `agenda-item status-${ag.status}`;

  const left = document.createElement("div");

  const topLine = document.createElement("div");
  topLine.style.display = "flex";
  topLine.style.alignItems = "center";
  topLine.style.gap = "8px";
  topLine.style.flexWrap = "wrap";

  const timeEl = document.createElement("strong");
  timeEl.style.fontSize = "1rem";
  timeEl.textContent = `${ag.data_br} • ${ag.horario} – ${ag.horario_fim}`;
  topLine.appendChild(timeEl);

  const statusBadge = document.createElement("span");
  statusBadge.className = `badge badge-${ag.status}`;
  statusBadge.textContent =
    ag.status === "confirmado"
      ? "Confirmado"
      : ag.status === "concluido"
      ? "Concluído"
      : "Cancelado";
  topLine.appendChild(statusBadge);

  const originBadge = document.createElement("span");
  originBadge.className = `badge badge-${ag.origem}`;
  originBadge.textContent = ag.origem === "whatsapp" ? "WhatsApp" : "Site";
  topLine.appendChild(originBadge);

  if (!ag.ia_ativa) {
    const iaBadge = document.createElement("span");
    iaBadge.className = "badge badge-warning";
    iaBadge.textContent = "IA Pausada";
    topLine.appendChild(iaBadge);
  }

  const srvLine = document.createElement("div");
  srvLine.style.fontWeight = "600";
  srvLine.style.marginTop = "4px";
  srvLine.textContent = `${ag.servico_nome || "Serviço"} • ${ag.preco_formatado}`;

  const clientLine = document.createElement("div");
  clientLine.style.fontSize = "0.92rem";
  clientLine.style.marginTop = "2px";
  const clientLabel = document.createElement("strong");
  clientLabel.textContent = `Cliente: ${ag.cliente_nome}`;
  clientLine.appendChild(clientLabel);

  if (ag.cliente_telefone && ag.cliente_telefone !== "00000000000") {
    const sep = document.createElement("span");
    sep.style.color = "var(--text-muted)";
    sep.textContent = " • ";
    clientLine.appendChild(sep);

    const wa = document.createElement("a");
    wa.href = `https://wa.me/${ag.cliente_telefone}`;
    wa.target = "_blank";
    wa.rel = "noopener";
    wa.textContent = `WhatsApp (${ag.cliente_telefone})`;
    clientLine.appendChild(wa);
  }

  left.appendChild(topLine);
  left.appendChild(srvLine);
  left.appendChild(clientLine);

  const actions = document.createElement("div");
  actions.className = "agenda-actions";

  if (ag.status !== "confirmado") {
    const btnConfirm = document.createElement("button");
    btnConfirm.type = "button";
    btnConfirm.className = "btn btn-success btn-sm";
    btnConfirm.textContent = "Confirmar";
    btnConfirm.addEventListener("click", () => patchAppointment(ag.id, { status: "confirmado" }));
    actions.appendChild(btnConfirm);
  }

  if (ag.status === "confirmado") {
    const btnDone = document.createElement("button");
    btnDone.type = "button";
    btnDone.className = "btn btn-success btn-sm";
    btnDone.textContent = "Concluir";
    btnDone.addEventListener("click", () => patchAppointment(ag.id, { status: "concluido" }));
    actions.appendChild(btnDone);
  }

  const btnEdit = document.createElement("button");
  btnEdit.type = "button";
  btnEdit.className = "btn btn-outline btn-sm";
  btnEdit.textContent = "Editar";
  btnEdit.addEventListener("click", () => openAppointmentModal(ag));
  actions.appendChild(btnEdit);

  const btnToggleIa = document.createElement("button");
  btnToggleIa.type = "button";
  btnToggleIa.className = ag.ia_ativa ? "btn btn-warning btn-sm" : "btn btn-outline btn-sm";
  btnToggleIa.textContent = ag.ia_ativa ? "Pausar IA" : "Ativar IA";
  btnToggleIa.addEventListener("click", () =>
    patchAppointment(ag.id, { ia_ativa: !ag.ia_ativa })
  );
  actions.appendChild(btnToggleIa);

  if (ag.status !== "cancelado") {
    const btnCancel = document.createElement("button");
    btnCancel.type = "button";
    btnCancel.className = "btn btn-danger btn-sm";
    btnCancel.textContent = "Cancelar";
    btnCancel.addEventListener("click", () => patchAppointment(ag.id, { status: "cancelado" }));
    actions.appendChild(btnCancel);
  }

  card.appendChild(left);
  card.appendChild(actions);
  return card;
}

async function patchAppointment(id, patch) {
  try {
    await apiFetch(`/api/admin/agendamentos/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    showToast("Agendamento atualizado.");
    await refreshAgendaBundle();
  } catch (err) {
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

function openAppointmentModal(ag = null) {
  populateServiceSelect();
  const editFields = document.getElementById("ag-edit-only-fields");

  if (ag) {
    document.getElementById("modal-ag-title").textContent = "Editar Agendamento";
    document.getElementById("ag-id").value = String(ag.id);
    document.getElementById("ag-cliente-nome").value = ag.cliente_nome;
    document.getElementById("ag-cliente-telefone").value = ag.cliente_telefone;
    document.getElementById("ag-servico").value = String(ag.servico_id);
    document.getElementById("ag-data").value = ag.data;
    document.getElementById("ag-horario").value = ag.horario;
    document.getElementById("ag-status").value = ag.status;
    document.getElementById("ag-ia-ativa").value = String(ag.ia_ativa);
    editFields.classList.remove("hidden");
  } else {
    document.getElementById("modal-ag-title").textContent = "Novo Agendamento";
    document.getElementById("ag-id").value = "";
    document.getElementById("ag-cliente-nome").value = "";
    document.getElementById("ag-cliente-telefone").value = "";
    document.getElementById("ag-data").value = state.dataRef;
    document.getElementById("ag-horario").value = "14:00";
    editFields.classList.add("hidden");
  }

  elModalAg.classList.remove("hidden");
}

document.getElementById("btn-new-appointment").addEventListener("click", () => {
  openAppointmentModal(null);
});

document.getElementById("btn-close-ag-modal").addEventListener("click", () => {
  elModalAg.classList.add("hidden");
});

document.getElementById("form-modal-agendamento").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("ag-id").value;
  const payload = {
    cliente_nome: document.getElementById("ag-cliente-nome").value.trim(),
    cliente_telefone: document.getElementById("ag-cliente-telefone").value.trim(),
    servico_id: Number(document.getElementById("ag-servico").value),
    data: document.getElementById("ag-data").value,
    horario: document.getElementById("ag-horario").value,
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
      await apiFetch("/api/admin/agendamentos", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("Agendamento criado!");
    }
    elModalAg.classList.add("hidden");
    await refreshAgendaBundle();
  } catch (err) {
    showToast(err.message, "error");
  }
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

  try {
    await apiFetch("/api/admin/bloqueios", {
      method: "POST",
      body: JSON.stringify({
        data_inicio: document.getElementById("bl-data").value,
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
      title.textContent = `${c.cliente_nome || "Cliente"} (${c.telefone})`;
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

if (state.password) {
  enterAdmin();
}
