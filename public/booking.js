const DIAS_CURTOS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];

const state = {
  hoje: "",
  diasFuncionamento: [2, 3, 4, 5, 6],
  servicos: [],
  selectedService: null,
  selectedDate: "",
  selectedSlot: null,
};

const elServices = document.getElementById("services-list");
const elStepDatetime = document.getElementById("step-datetime");
const elDateStrip = document.getElementById("date-strip");
const elCustomDate = document.getElementById("custom-date");
const elSlotsContainer = document.getElementById("slots-container");
const elStepClient = document.getElementById("step-client");
const elSummary = document.getElementById("booking-summary");
const elForm = document.getElementById("booking-form");
const elNome = document.getElementById("cliente-nome");
const elTelefone = document.getElementById("cliente-telefone");
const elBtnSubmit = document.getElementById("btn-submit");
const elError = document.getElementById("error-banner");
const elBookingFlow = document.getElementById("booking-flow");
const elConfirmationView = document.getElementById("confirmation-view");
const elConfirmationDetails = document.getElementById("confirmation-details");
const elBtnNewBooking = document.getElementById("btn-new-booking");

function showError(msg) {
  if (!msg) {
    elError.classList.add("hidden");
    elError.textContent = "";
    return;
  }
  elError.textContent = msg;
  elError.classList.remove("hidden");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function addDaysYMD(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${mm}-${dd}`;
}

function parseYMDInfo(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return {
    weekday: dt.getUTCDay(),
    weekdayLabel: DIAS_CURTOS[dt.getUTCDay()],
    dm: `${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}`,
    fullBR: `${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}/${y}`,
  };
}

function formatPhoneMask(value) {
  const digits = value.replace(/\D+/g, "").slice(0, 11);
  if (digits.length <= 2) return digits;
  if (digits.length <= 6) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
  if (digits.length <= 10) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  }
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
}

elTelefone.addEventListener("input", () => {
  elTelefone.value = formatPhoneMask(elTelefone.value);
});

async function loadPublicConfig() {
  try {
    const res = await fetch("/api/public/config");
    const data = await res.json();
    if (!res.ok) throw new Error(data.erro || "Erro ao carregar catálogo.");

    state.hoje = data.hoje;
    state.diasFuncionamento = data.funcionamento.dias_funcionamento;
    state.servicos = data.servicos;
    elCustomDate.min = state.hoje;

    renderServices();
  } catch (err) {
    showError(err.message || "Não foi possível carregar os serviços.");
  }
}

function renderServices() {
  elServices.innerHTML = "";
  if (state.servicos.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "Nenhum serviço disponível no momento.";
    elServices.appendChild(empty);
    return;
  }

  for (const srv of state.servicos) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "service-option" +
      (state.selectedService?.id === srv.id ? " selected" : "");

    const left = document.createElement("div");
    const title = document.createElement("div");
    title.className = "service-name";
    title.textContent = srv.nome;

    const meta = document.createElement("div");
    meta.className = "service-meta";
    meta.textContent = `Duração: ${srv.duracao_formatada}`;
    left.appendChild(title);
    left.appendChild(meta);

    const price = document.createElement("div");
    price.className = "service-price";
    price.textContent = srv.preco_formatado;

    btn.appendChild(left);
    btn.appendChild(price);

    btn.addEventListener("click", () => selectService(srv));
    elServices.appendChild(btn);
  }
}

function selectService(srv) {
  showError("");
  state.selectedService = srv;
  state.selectedSlot = null;
  elStepClient.classList.add("hidden");
  renderServices();

  elStepDatetime.classList.remove("hidden");

  if (!state.selectedDate) {
    // Escolhe o primeiro dia útil a partir de hoje
    for (let i = 0; i < 14; i++) {
      const candidate = addDaysYMD(state.hoje, i);
      const info = parseYMDInfo(candidate);
      if (state.diasFuncionamento.includes(info.weekday)) {
        state.selectedDate = candidate;
        break;
      }
    }
    if (!state.selectedDate) state.selectedDate = state.hoje;
  }

  elCustomDate.value = state.selectedDate;
  renderDateStrip();
  loadSlots();
}

function renderDateStrip() {
  elDateStrip.innerHTML = "";
  for (let i = 0; i < 14; i++) {
    const ymd = addDaysYMD(state.hoje, i);
    const info = parseYMDInfo(ymd);
    const works = state.diasFuncionamento.includes(info.weekday);

    const pill = document.createElement("button");
    pill.type = "button";
    pill.disabled = !works;
    pill.className =
      "date-pill" + (state.selectedDate === ymd ? " selected" : "");

    const wd = document.createElement("span");
    wd.className = "wd";
    wd.textContent = i === 0 ? "Hoje" : info.weekdayLabel;

    const dm = document.createElement("span");
    dm.className = "dm";
    dm.textContent = info.dm;

    pill.appendChild(wd);
    pill.appendChild(dm);

    pill.addEventListener("click", () => {
      state.selectedDate = ymd;
      state.selectedSlot = null;
      elCustomDate.value = ymd;
      elStepClient.classList.add("hidden");
      renderDateStrip();
      loadSlots();
    });

    elDateStrip.appendChild(pill);
  }
}

elCustomDate.addEventListener("change", () => {
  if (!elCustomDate.value) return;
  state.selectedDate = elCustomDate.value;
  state.selectedSlot = null;
  elStepClient.classList.add("hidden");
  renderDateStrip();
  loadSlots();
});

async function loadSlots() {
  if (!state.selectedService || !state.selectedDate) return;
  elSlotsContainer.innerHTML =
    '<div class="empty-state">Consultando horários livres...</div>';

  try {
    const params = new URLSearchParams({
      servico_id: String(state.selectedService.id),
      data: state.selectedDate,
    });
    const res = await fetch(`/api/public/slots?${params.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.erro || "Erro ao buscar horários.");

    renderSlots(data.slots || []);
  } catch (err) {
    elSlotsContainer.innerHTML = "";
    showError(err.message || "Falha ao carregar horários.");
  }
}

function renderSlots(slots) {
  elSlotsContainer.innerHTML = "";

  if (slots.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent =
      "Não há horários livres em que este serviço caiba por completo nesta data. Escolha outro dia.";
    elSlotsContainer.appendChild(empty);
    return;
  }

  const grid = document.createElement("div");
  grid.className = "slots-grid";

  for (const slot of slots) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "slot-btn" +
      (state.selectedSlot?.horario === slot.horario ? " selected" : "");
    btn.textContent = slot.horario;

    btn.addEventListener("click", () => {
      state.selectedSlot = slot;
      renderSlots(slots);
      renderSummary();
      elStepClient.classList.remove("hidden");
      elStepClient.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });

    grid.appendChild(btn);
  }

  elSlotsContainer.appendChild(grid);
}

function createSummaryRow(label, value, bold = false) {
  const row = document.createElement("div");
  row.className = "summary-row";
  const spLabel = document.createElement("span");
  spLabel.style.color = "var(--text-muted)";
  spLabel.textContent = label;
  const spVal = document.createElement("span");
  if (bold) spVal.style.fontWeight = "700";
  spVal.textContent = value;
  row.appendChild(spLabel);
  row.appendChild(spVal);
  return row;
}

elNome.addEventListener("input", () => {
  if (state.selectedService && state.selectedSlot) {
    renderSummary();
  }
});

function renderSummary() {
  elSummary.innerHTML = "";
  if (!state.selectedService || !state.selectedSlot) return;

  const nomeDigitado = elNome.value.trim();
  if (nomeDigitado) {
    elSummary.appendChild(createSummaryRow("Cliente", nomeDigitado, true));
  }
  elSummary.appendChild(
    createSummaryRow("Serviço", state.selectedService.nome, true)
  );
  elSummary.appendChild(
    createSummaryRow(
      "Data",
      `${state.selectedSlot.dia_semana}, ${state.selectedSlot.data_br}`
    )
  );
  elSummary.appendChild(
    createSummaryRow(
      "Horário",
      `${state.selectedSlot.horario} às ${state.selectedSlot.horario_fim}`
    )
  );
  elSummary.appendChild(
    createSummaryRow("Valor", state.selectedService.preco_formatado, true)
  );
}

elForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.selectedService || !state.selectedSlot) return;

  showError("");
  elBtnSubmit.disabled = true;
  elBtnSubmit.textContent = "Confirmando...";

  try {
    const res = await fetch("/api/public/agendamentos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        servico_id: state.selectedService.id,
        data: state.selectedDate,
        horario: state.selectedSlot.horario,
        cliente_nome: elNome.value.trim(),
        cliente_telefone: elTelefone.value.trim(),
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.erro || "Não foi possível confirmar o agendamento.");
    }

    showConfirmation(data.confirmacao);
  } catch (err) {
    showError(err.message);
    loadSlots();
  } finally {
    elBtnSubmit.disabled = false;
    elBtnSubmit.textContent = "Confirmar agendamento";
  }
});

function showConfirmation(c) {
  elBookingFlow.classList.add("hidden");
  elConfirmationDetails.innerHTML = "";

  elConfirmationDetails.appendChild(createSummaryRow("Cliente", c.cliente_nome, true));
  elConfirmationDetails.appendChild(createSummaryRow("Serviço", c.servico_nome, true));
  elConfirmationDetails.appendChild(
    createSummaryRow("Data", `${c.dia_semana}, ${c.data_br}`)
  );
  elConfirmationDetails.appendChild(
    createSummaryRow("Horário", `${c.horario} (término previsto às ${c.horario_fim})`, true)
  );
  elConfirmationDetails.appendChild(
    createSummaryRow("Valor", c.preco_formatado, true)
  );

  elConfirmationView.classList.remove("hidden");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

elBtnNewBooking.addEventListener("click", () => {
  state.selectedSlot = null;
  elConfirmationView.classList.add("hidden");
  elStepClient.classList.add("hidden");
  elBookingFlow.classList.remove("hidden");
  loadSlots();
});

loadPublicConfig();
