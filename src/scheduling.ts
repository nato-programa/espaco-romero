import {
  Agendamento,
  Bloqueio,
  Configuracoes,
  Servico,
  SlotDisponivel,
} from "./types.ts";

// Fuso fixo de Brasília / São Paulo (UTC-3, sem horário de verão)
const SAO_PAULO_OFFSET_MINUTES = -180;
const SAO_PAULO_OFFSET_MS = SAO_PAULO_OFFSET_MINUTES * 60 * 1000;

const DIAS_SEMANA_COMPLETOS = [
  "domingo",
  "segunda-feira",
  "terça-feira",
  "quarta-feira",
  "quinta-feira",
  "sexta-feira",
  "sábado",
] as const;

const DIAS_SEMANA_CURTOS = [
  "domingo",
  "segunda",
  "terça",
  "quarta",
  "quinta",
  "sexta",
  "sábado",
] as const;

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function formatCurrencyBRL(precoCentavos: number): string {
  const negativo = precoCentavos < 0;
  const abs = Math.abs(Math.round(precoCentavos));
  const reais = Math.floor(abs / 100);
  const centavos = abs % 100;
  const reaisFormatado = reais.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${negativo ? "-" : ""}R$ ${reaisFormatado},${pad2(centavos)}`;
}

export function formatDuration(minutos: number): string {
  const h = Math.floor(minutos / 60);
  const m = minutos % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h}h`;
  return `${h}h${pad2(m)}`;
}

export function getEffectiveDurationMinutes(
  inicioIso: string,
  fimIso: string,
  fallbackMinutos = 60
): number {
  const iniMs = Date.parse(inicioIso);
  const fimMs = Date.parse(fimIso);
  if (!Number.isNaN(iniMs) && !Number.isNaN(fimMs) && fimMs > iniMs) {
    return Math.max(5, Math.round((fimMs - iniMs) / 60000));
  }
  return fallbackMinutos;
}

export function normalizeSearchPrefix(text: string): string {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/**
 * Busca de clientes por prefixo do nome (ignorando acento e maiúscula/minúscula)
 * ou pelos dígitos do telefone (ignorando formatação).
 */
export function matchesClientPrefixSearch(
  nome: string,
  telefone: string,
  busca?: string
): boolean {
  const raw = String(busca ?? "").trim();
  if (!raw) return true;
  const normBusca = normalizeSearchPrefix(raw);
  const hasLetters = /[a-z]/.test(normBusca);
  if (hasLetters) {
    return normalizeSearchPrefix(nome).startsWith(normBusca);
  }
  const digits = raw.replace(/\D+/g, "");
  if (!digits) return false;
  const telDigits = String(telefone ?? "").replace(/\D+/g, "");
  return telDigits.includes(digits);
}

export function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D+/g, "");
  if (!digits) return "";
  // Se digitou DDD + número nacional (10 ou 11 dígitos) sem DDI 55, prefixa 55
  if ((digits.length === 10 || digits.length === 11) && !digits.startsWith("55")) {
    return `55${digits}`;
  }
  return digits;
}

/**
 * Gera variantes com e sem o nono dígito brasileiro (DDI 55 + DDD + 8/9 dígitos)
 * para garantir que reservas feitas no site batam com o número entregue pela Meta API.
 */
export function phoneMatchVariants(raw: string): string[] {
  const norm = normalizePhone(raw);
  if (!norm) return [];
  const set = new Set<string>([norm]);
  if (norm.startsWith("55") && norm.length === 13 && norm[4] === "9") {
    // 55 + DD + 9 + XXXXYYYY -> também aceita 55 + DD + XXXXYYYY
    set.add(norm.slice(0, 4) + norm.slice(5));
  } else if (norm.startsWith("55") && norm.length === 12) {
    // 55 + DD + XXXXYYYY -> também aceita 55 + DD + 9 + XXXXYYYY
    set.add(norm.slice(0, 4) + "9" + norm.slice(4));
  }
  return Array.from(set);
}

export function isValidDateYMD(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function isValidTimeHM(timeStr: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(timeStr)) return false;
  const [h, m] = timeStr.split(":").map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

export function timeHMToMinutes(timeStr: string): number {
  const [h, m] = timeStr.split(":").map(Number);
  return h * 60 + m;
}

export function minutesToTimeHM(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

/**
 * Converte data YYYY-MM-DD + hora HH:MM no fuso de São Paulo (-03:00) para epoch ms.
 */
export function saoPauloLocalToMs(dateStr: string, timeStr: string): number {
  if (!isValidDateYMD(dateStr)) {
    throw new Error(`Data inválida: ${dateStr}. Use YYYY-MM-DD.`);
  }
  if (!isValidTimeHM(timeStr)) {
    throw new Error(`Horário inválido: ${timeStr}. Use HH:MM.`);
  }
  const [y, mo, d] = dateStr.split("-").map(Number);
  const [h, mi] = timeStr.split(":").map(Number);
  const asUtcMs = Date.UTC(y, mo - 1, d, h, mi, 0, 0);
  return asUtcMs - SAO_PAULO_OFFSET_MS;
}

export function saoPauloLocalToIso(dateStr: string, timeStr: string): string {
  return new Date(saoPauloLocalToMs(dateStr, timeStr)).toISOString();
}

export interface SaoPauloParts {
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
  weekday: number; // 0..6
  weekdayName: string; // ex: "terça-feira"
  weekdayShort: string; // ex: "terça"
  dateBR: string; // DD/MM/YYYY
  shortDateBR: string; // DD/MM
}

export function toSaoPauloParts(input: string | number | Date): SaoPauloParts {
  const ms = typeof input === "number"
    ? input
    : typeof input === "string"
    ? Date.parse(input)
    : input.getTime();

  const shifted = new Date(ms + SAO_PAULO_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const mo = shifted.getUTCMonth() + 1;
  const d = shifted.getUTCDate();
  const wd = shifted.getUTCDay();
  const h = shifted.getUTCHours();
  const mi = shifted.getUTCMinutes();

  return {
    date: `${y}-${pad2(mo)}-${pad2(d)}`,
    time: `${pad2(h)}:${pad2(mi)}`,
    weekday: wd,
    weekdayName: DIAS_SEMANA_COMPLETOS[wd],
    weekdayShort: DIAS_SEMANA_CURTOS[wd],
    dateBR: `${pad2(d)}/${pad2(mo)}/${y}`,
    shortDateBR: `${pad2(d)}/${pad2(mo)}`,
  };
}

export function addDaysYMD(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function getDayBoundsIso(dateStr: string): { startIso: string; endIso: string } {
  const startMs = saoPauloLocalToMs(dateStr, "00:00");
  const nextDayMs = saoPauloLocalToMs(addDaysYMD(dateStr, 1), "00:00");
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(nextDayMs).toISOString(),
  };
}

interface BusyInterval {
  startMs: number;
  endMs: number;
}

function collectBusyIntervalsForDate(
  dateStr: string,
  config: Configuracoes,
  agendamentos: Agendamento[],
  bloqueios: Bloqueio[],
  excludeAgendamentoId?: number
): BusyInterval[] {
  const intervals: BusyInterval[] = [];

  for (const ag of agendamentos) {
    if (ag.status !== "confirmado") continue;
    if (excludeAgendamentoId !== undefined && ag.id === excludeAgendamentoId) continue;
    intervals.push({
      startMs: Date.parse(ag.inicio),
      endMs: Date.parse(ag.fim),
    });
  }

  for (const bl of bloqueios) {
    intervals.push({
      startMs: Date.parse(bl.inicio),
      endMs: Date.parse(bl.fim),
    });
  }

  if (
    config.almoco_ativo &&
    isValidTimeHM(config.almoco_inicio) &&
    isValidTimeHM(config.almoco_fim)
  ) {
    const lunchStartMs = saoPauloLocalToMs(dateStr, config.almoco_inicio);
    const lunchEndMs = saoPauloLocalToMs(dateStr, config.almoco_fim);
    if (lunchEndMs > lunchStartMs) {
      intervals.push({ startMs: lunchStartMs, endMs: lunchEndMs });
    }
  }

  return intervals;
}

function overlapsAny(startMs: number, endMs: number, busy: BusyInterval[]): boolean {
  for (const b of busy) {
    if (startMs < b.endMs && endMs > b.startMs) {
      return true;
    }
  }
  return false;
}

export interface ComputeSlotsOptions {
  dateStr: string; // YYYY-MM-DD
  duracaoMinutos: number;
  config: Configuracoes;
  agendamentos: Agendamento[];
  bloqueios: Bloqueio[];
  nowMs?: number;
  gridMinutes?: number;
  excludeAgendamentoId?: number;
  allowPastSlots?: boolean;
}

/**
 * Calcula todos os horários livres em `dateStr` nos quais o serviço INTEIRO cabe
 * antes do próximo agendamento, bloqueio, almoço ou fechamento do salão.
 */
export function computeAvailableSlotsForDate(opts: ComputeSlotsOptions): SlotDisponivel[] {
  const {
    dateStr,
    duracaoMinutos,
    config,
    agendamentos,
    bloqueios,
    nowMs = Date.now(),
    gridMinutes = 30,
    excludeAgendamentoId,
    allowPastSlots = false,
  } = opts;

  if (!isValidDateYMD(dateStr) || duracaoMinutos <= 0) return [];

  const dayAnchorParts = toSaoPauloParts(saoPauloLocalToMs(dateStr, "12:00"));
  if (!config.dias_funcionamento.includes(dayAnchorParts.weekday)) {
    return [];
  }

  const dayOpenMs = saoPauloLocalToMs(dateStr, config.horario_inicio);
  const dayCloseMs = saoPauloLocalToMs(dateStr, config.horario_fim);
  const duracaoMs = duracaoMinutos * 60 * 1000;

  if (dayOpenMs + duracaoMs > dayCloseMs) {
    return [];
  }

  const busy = collectBusyIntervalsForDate(
    dateStr,
    config,
    agendamentos,
    bloqueios,
    excludeAgendamentoId
  );

  // Gera candidatos na grade de 30 em 30 min + fins exatos de intervalos ocupados no dia
  const candidateSet = new Set<number>();
  const stepMs = gridMinutes * 60 * 1000;
  for (let t = dayOpenMs; t + duracaoMs <= dayCloseMs; t += stepMs) {
    candidateSet.add(t);
  }
  for (const b of busy) {
    if (b.endMs >= dayOpenMs && b.endMs + duracaoMs <= dayCloseMs) {
      candidateSet.add(b.endMs);
    }
  }

  const sortedCandidates = Array.from(candidateSet).sort((a, b) => a - b);
  const slots: SlotDisponivel[] = [];

  for (const startMs of sortedCandidates) {
    if (!allowPastSlots && startMs <= nowMs) continue;
    const endMs = startMs + duracaoMs;
    if (endMs > dayCloseMs) continue;
    if (overlapsAny(startMs, endMs, busy)) continue;

    const startParts = toSaoPauloParts(startMs);
    const endParts = toSaoPauloParts(endMs);
    slots.push({
      data: startParts.date,
      dia_semana: startParts.weekdayName,
      dia_semana_curto: startParts.weekdayShort,
      data_br: startParts.dateBR,
      data_curta_br: startParts.shortDateBR,
      horario: startParts.time,
      horario_fim: endParts.time,
      inicio_iso: new Date(startMs).toISOString(),
      fim_iso: new Date(endMs).toISOString(),
    });
  }

  return slots;
}

/**
 * Verifica se um horário exato (mesmo fora da grade de 30 min) comporta o serviço inteiro.
 */
export function isExactSlotAvailable(opts: {
  dateStr: string;
  timeStr: string;
  duracaoMinutos: number;
  config: Configuracoes;
  agendamentos: Agendamento[];
  bloqueios: Bloqueio[];
  nowMs?: number;
  excludeAgendamentoId?: number;
  allowPastSlots?: boolean;
}): { available: boolean; reason?: string; slot?: SlotDisponivel } {
  const {
    dateStr,
    timeStr,
    duracaoMinutos,
    config,
    agendamentos,
    bloqueios,
    nowMs = Date.now(),
    excludeAgendamentoId,
    allowPastSlots = false,
  } = opts;

  if (!isValidDateYMD(dateStr) || !isValidTimeHM(timeStr)) {
    return { available: false, reason: "Data ou horário em formato inválido." };
  }

  const startMs = saoPauloLocalToMs(dateStr, timeStr);
  const endMs = startMs + duracaoMinutos * 60 * 1000;
  const startParts = toSaoPauloParts(startMs);

  if (!config.dias_funcionamento.includes(startParts.weekday)) {
    return {
      available: false,
      reason: `O salão não funciona em ${startParts.weekdayName}.`,
    };
  }

  if (!allowPastSlots && startMs <= nowMs) {
    return { available: false, reason: "Este horário já passou." };
  }

  const dayOpenMs = saoPauloLocalToMs(dateStr, config.horario_inicio);
  const dayCloseMs = saoPauloLocalToMs(dateStr, config.horario_fim);

  if (startMs < dayOpenMs || endMs > dayCloseMs) {
    return {
      available: false,
      reason: `O serviço termina às ${toSaoPauloParts(endMs).time}, fora do horário de funcionamento (${config.horario_inicio} às ${config.horario_fim}).`,
    };
  }

  const busy = collectBusyIntervalsForDate(
    dateStr,
    config,
    agendamentos,
    bloqueios,
    excludeAgendamentoId
  );

  if (overlapsAny(startMs, endMs, busy)) {
    return {
      available: false,
      reason: "Já existe agendamento ou bloqueio neste intervalo.",
    };
  }

  const endParts = toSaoPauloParts(endMs);
  return {
    available: true,
    slot: {
      data: startParts.date,
      dia_semana: startParts.weekdayName,
      dia_semana_curto: startParts.weekdayShort,
      data_br: startParts.dateBR,
      data_curta_br: startParts.shortDateBR,
      horario: startParts.time,
      horario_fim: endParts.time,
      inicio_iso: new Date(startMs).toISOString(),
      fim_iso: new Date(endMs).toISOString(),
    },
  };
}

/**
 * Encontra os `count` (padrão: 2) horários livres mais próximos de `requestedDate` + `requestedTime`.
 * No mesmo dia prioriza os horários livres mais próximos do pedido; nos próximos dias úteis
 * prioriza horários próximos à mesma faixa de hora pedida pela cliente.
 */
export function findNearestAvailableSlots(opts: {
  requestedDate: string;
  requestedTime: string;
  duracaoMinutos: number;
  config: Configuracoes;
  agendamentos: Agendamento[];
  bloqueios: Bloqueio[];
  nowMs?: number;
  count?: number;
  maxDaysAhead?: number;
  excludeAgendamentoId?: number;
}): SlotDisponivel[] {
  const {
    requestedDate,
    requestedTime,
    duracaoMinutos,
    config,
    agendamentos,
    bloqueios,
    nowMs = Date.now(),
    count = 2,
    maxDaysAhead = 14,
    excludeAgendamentoId,
  } = opts;

  if (!isValidDateYMD(requestedDate) || !isValidTimeHM(requestedTime)) {
    return [];
  }

  const requestedMs = saoPauloLocalToMs(requestedDate, requestedTime);
  const requestedMinutes = timeHMToMinutes(requestedTime);
  const results: SlotDisponivel[] = [];

  for (let offset = 0; offset <= maxDaysAhead && results.length < count; offset++) {
    const candidateDate = addDaysYMD(requestedDate, offset);
    const daySlots = computeAvailableSlotsForDate({
      dateStr: candidateDate,
      duracaoMinutos,
      config,
      agendamentos,
      bloqueios,
      nowMs,
      excludeAgendamentoId,
    });

    if (daySlots.length === 0) continue;

    if (offset === 0) {
      const rankedSameDay = [...daySlots].sort((a, b) => {
        const aMs = Date.parse(a.inicio_iso);
        const bMs = Date.parse(b.inicio_iso);
        const diffA = Math.abs(aMs - requestedMs);
        const diffB = Math.abs(bMs - requestedMs);
        if (diffA !== diffB) return diffA - diffB;
        // Em caso de empate (ex: 13:00 vs 15:00 para pedido 14:00), prefere horário posterior
        return bMs - aMs;
      });
      for (const s of rankedSameDay) {
        if (results.length >= count) break;
        results.push(s);
      }
    } else {
      const rankedNextDay = [...daySlots].sort((a, b) => {
        const diffA = Math.abs(timeHMToMinutes(a.horario) - requestedMinutes);
        const diffB = Math.abs(timeHMToMinutes(b.horario) - requestedMinutes);
        if (diffA !== diffB) return diffA - diffB;
        return timeHMToMinutes(a.horario) - timeHMToMinutes(b.horario);
      });
      for (const s of rankedNextDay) {
        if (results.length >= count) break;
        results.push(s);
      }
    }
  }

  return results;
}

/**
 * Monta uma tabela de referência dos próximos 15 dias para o prompt da assistente Gemini,
 * evitando erros de calendário e destacando datas ambíguas (ex: qual terça-feira).
 */
export function buildUpcomingCalendarCheatSheet(nowMs = Date.now()): string {
  const today = toSaoPauloParts(nowMs);
  const lines: string[] = [];
  for (let i = 0; i <= 14; i++) {
    const dateStr = addDaysYMD(today.date, i);
    const p = toSaoPauloParts(saoPauloLocalToMs(dateStr, "12:00"));
    const label = i === 0 ? " (HOJE)" : i === 1 ? " (AMANHÃ)" : "";
    lines.push(`- ${p.date} (${p.dateBR}): ${p.weekdayName}${label}`);
  }
  return lines.join("\n");
}

/**
 * Avalia conflitos de um intervalo específico, separando conflito real com outro
 * agendamento (NUNCA permitido, nem com override) de restrições de bloqueio/almoço/horário
 * (permitidas exclusivamente para a administradora com confirmação de override).
 */
export function inspectIntervalConflicts(opts: {
  dateStr: string;
  startTimeStr: string;
  duracaoMinutos: number;
  config: Configuracoes;
  agendamentos: Agendamento[];
  bloqueios: Bloqueio[];
  excludeAgendamentoId?: number;
}): {
  inicioIso: string;
  fimIso: string;
  conflitoAgendamento: Agendamento | null;
  motivosBloqueio: string[];
} {
  const {
    dateStr,
    startTimeStr,
    duracaoMinutos,
    config,
    agendamentos,
    bloqueios,
    excludeAgendamentoId,
  } = opts;

  const startMs = saoPauloLocalToMs(dateStr, startTimeStr);
  const endMs = startMs + duracaoMinutos * 60 * 1000;
  const startParts = toSaoPauloParts(startMs);
  const endParts = toSaoPauloParts(endMs);

  let conflitoAgendamento: Agendamento | null = null;
  for (const ag of agendamentos) {
    if (ag.status !== "confirmado") continue;
    if (excludeAgendamentoId !== undefined && ag.id === excludeAgendamentoId) continue;
    const aStart = Date.parse(ag.inicio);
    const aEnd = Date.parse(ag.fim);
    if (startMs < aEnd && endMs > aStart) {
      conflitoAgendamento = ag;
      break;
    }
  }

  const motivosBloqueio: string[] = [];

  if (!config.dias_funcionamento.includes(startParts.weekday)) {
    motivosBloqueio.push(`dia fora do funcionamento (${startParts.weekdayName})`);
  }

  const dayOpenMs = saoPauloLocalToMs(dateStr, config.horario_inicio);
  const dayCloseMs = saoPauloLocalToMs(dateStr, config.horario_fim);
  if (startMs < dayOpenMs || endMs > dayCloseMs) {
    motivosBloqueio.push(
      `fora do horário de funcionamento (${startParts.time}–${endParts.time}, expediente ${config.horario_inicio}–${config.horario_fim})`
    );
  }

  if (
    config.almoco_ativo &&
    isValidTimeHM(config.almoco_inicio) &&
    isValidTimeHM(config.almoco_fim)
  ) {
    const lunchStartMs = saoPauloLocalToMs(dateStr, config.almoco_inicio);
    const lunchEndMs = saoPauloLocalToMs(dateStr, config.almoco_fim);
    if (startMs < lunchEndMs && endMs > lunchStartMs) {
      motivosBloqueio.push(`horário de almoço (${config.almoco_inicio}–${config.almoco_fim})`);
    }
  }

  for (const bl of bloqueios) {
    const bStart = Date.parse(bl.inicio);
    const bEnd = Date.parse(bl.fim);
    if (startMs < bEnd && endMs > bStart) {
      motivosBloqueio.push(`bloqueio: ${bl.motivo}`);
    }
  }

  return {
    inicioIso: new Date(startMs).toISOString(),
    fimIso: new Date(endMs).toISOString(),
    conflitoAgendamento,
    motivosBloqueio,
  };
}

export interface SessionSegment {
  servico: Servico;
  inicioIso: string;
  fimIso: string;
  horarioInicio: string;
  horarioFim: string;
}

/**
 * Monta e valida uma sessão com 1 ou mais procedimentos consecutivos sem intervalo.
 */
export function buildAndValidateSession(opts: {
  dateStr: string;
  startTimeStr: string;
  servicos: Servico[];
  config: Configuracoes;
  agendamentos: Agendamento[];
  bloqueios: Bloqueio[];
  nowMs?: number;
  allowPastSlots?: boolean;
  excludeAgendamentoId?: number;
}): {
  segments: SessionSegment[];
  duracaoTotalMinutos: number;
  precoTotalCentavos: number;
  conflitoAgendamento: Agendamento | null;
  motivosBloqueio: string[];
  motivoPassado: string | null;
} {
  const {
    dateStr,
    startTimeStr,
    servicos,
    config,
    agendamentos,
    bloqueios,
    nowMs = Date.now(),
    allowPastSlots = false,
    excludeAgendamentoId,
  } = opts;

  let cursorMs = saoPauloLocalToMs(dateStr, startTimeStr);
  const motivoPassado =
    !allowPastSlots && cursorMs <= nowMs ? "Este horário já passou." : null;

  const segments: SessionSegment[] = [];
  let duracaoTotalMinutos = 0;
  let precoTotalCentavos = 0;
  let conflitoAgendamento: Agendamento | null = null;
  const motivosSet = new Set<string>();

  for (const srv of servicos) {
    const segStartParts = toSaoPauloParts(cursorMs);
    const res = inspectIntervalConflicts({
      dateStr: segStartParts.date,
      startTimeStr: segStartParts.time,
      duracaoMinutos: srv.duracao_minutos,
      config,
      agendamentos,
      bloqueios,
      excludeAgendamentoId,
    });
    if (res.conflitoAgendamento && !conflitoAgendamento) {
      conflitoAgendamento = res.conflitoAgendamento;
    }
    for (const m of res.motivosBloqueio) motivosSet.add(m);

    const segEndMs = cursorMs + srv.duracao_minutos * 60 * 1000;
    const segEndParts = toSaoPauloParts(segEndMs);
    segments.push({
      servico: srv,
      inicioIso: new Date(cursorMs).toISOString(),
      fimIso: new Date(segEndMs).toISOString(),
      horarioInicio: segStartParts.time,
      horarioFim: segEndParts.time,
    });

    duracaoTotalMinutos += srv.duracao_minutos;
    precoTotalCentavos += srv.preco_centavos;
    cursorMs = segEndMs;
  }

  return {
    segments,
    duracaoTotalMinutos,
    precoTotalCentavos,
    conflitoAgendamento,
    motivosBloqueio: Array.from(motivosSet),
    motivoPassado,
  };
}

/**
 * Retorna apenas os serviços ativos que cabem IMEDIATAMENTE a partir de `startAfterTimeStr`
 * em `dateStr`, sem invadir outro agendamento, bloqueio, almoço ou fechamento.
 */
export function computeNextSessionServices(opts: {
  dateStr: string;
  startAfterTimeStr: string;
  servicosAtivos: Servico[];
  config: Configuracoes;
  agendamentos: Agendamento[];
  bloqueios: Bloqueio[];
  nowMs?: number;
}): Array<Servico & { horario_inicio: string; horario_fim: string }> {
  const {
    dateStr,
    startAfterTimeStr,
    servicosAtivos,
    config,
    agendamentos,
    bloqueios,
    nowMs = Date.now(),
  } = opts;

  const disponiveis: Array<Servico & { horario_inicio: string; horario_fim: string }> = [];

  for (const srv of servicosAtivos) {
    if (!srv.ativo) continue;
    const check = isExactSlotAvailable({
      dateStr,
      timeStr: startAfterTimeStr,
      duracaoMinutos: srv.duracao_minutos,
      config,
      agendamentos,
      bloqueios,
      nowMs,
    });
    if (check.available && check.slot) {
      disponiveis.push({
        ...srv,
        horario_inicio: check.slot.horario,
        horario_fim: check.slot.horario_fim,
      });
    }
  }

  return disponiveis;
}

export type FrequenciaRecorrente = "semanal" | "quinzenal";

export interface OcorrenciaRecorrentePreview {
  data: string; // YYYY-MM-DD
  data_br: string;
  dia_semana: string;
  horario: string;
  horario_fim: string;
  inicio_iso: string;
  fim_iso: string;
  status: "livre" | "pulada";
  motivo_pulada?: string;
  usa_override?: boolean;
}

/**
 * Gera a lista de datas de uma série semanal (+7d) ou quinzenal (+14d) e valida
 * cada ocorrência contra agendamentos existentes (nunca sobrescreve) e bloqueios.
 */
export function generateRecurringPreview(opts: {
  dataInicio: string; // YYYY-MM-DD
  dataFim?: string; // YYYY-MM-DD opcional
  numOcorrencias?: number; // opcional
  diaSemana: number; // 0..6
  horario: string; // HH:MM
  frequencia: FrequenciaRecorrente;
  duracaoMinutos: number;
  config: Configuracoes;
  agendamentos: Agendamento[];
  bloqueios: Bloqueio[];
  overrideBloqueio?: boolean;
}): OcorrenciaRecorrentePreview[] {
  const {
    dataInicio,
    dataFim,
    numOcorrencias,
    diaSemana,
    horario,
    frequencia,
    duracaoMinutos,
    config,
    agendamentos,
    bloqueios,
    overrideBloqueio = false,
  } = opts;

  if (!isValidDateYMD(dataInicio) || !isValidTimeHM(horario)) return [];
  if (diaSemana < 0 || diaSemana > 6) return [];

  // Encontra a primeira data >= dataInicio que cai em `diaSemana`
  const startWd = toSaoPauloParts(saoPauloLocalToMs(dataInicio, "12:00")).weekday;
  const deltaDays = (diaSemana - startWd + 7) % 7;
  let currentDate = addDaysYMD(dataInicio, deltaDays);

  const stepDays = frequencia === "quinzenal" ? 14 : 7;
  const maxCount = numOcorrencias
    ? Math.min(Math.max(1, numOcorrencias), 52)
    : 52;
  const hasEndDate = Boolean(dataFim && isValidDateYMD(dataFim));

  const dates: string[] = [];
  while (dates.length < maxCount) {
    if (hasEndDate && currentDate > dataFim!) break;
    dates.push(currentDate);
    currentDate = addDaysYMD(currentDate, stepDays);
  }

  return dates.map((d) => {
    const startMs = saoPauloLocalToMs(d, horario);
    const endMs = startMs + duracaoMinutos * 60 * 1000;
    const pIni = toSaoPauloParts(startMs);
    const pFim = toSaoPauloParts(endMs);

    const check = inspectIntervalConflicts({
      dateStr: d,
      startTimeStr: horario,
      duracaoMinutos,
      config,
      agendamentos,
      bloqueios,
    });

    if (check.conflitoAgendamento) {
      const cIni = toSaoPauloParts(check.conflitoAgendamento.inicio).time;
      const cFim = toSaoPauloParts(check.conflitoAgendamento.fim).time;
      return {
        data: pIni.date,
        data_br: pIni.dateBR,
        dia_semana: pIni.weekdayName,
        horario: pIni.time,
        horario_fim: pFim.time,
        inicio_iso: check.inicioIso,
        fim_iso: check.fimIso,
        status: "pulada",
        motivo_pulada: `Horário ocupado por ${check.conflitoAgendamento.cliente_nome} (${cIni}–${cFim})`,
      };
    }

    if (check.motivosBloqueio.length > 0 && !overrideBloqueio) {
      return {
        data: pIni.date,
        data_br: pIni.dateBR,
        dia_semana: pIni.weekdayName,
        horario: pIni.time,
        horario_fim: pFim.time,
        inicio_iso: check.inicioIso,
        fim_iso: check.fimIso,
        status: "pulada",
        motivo_pulada: `Bloqueado (${check.motivosBloqueio.join(", ")})`,
      };
    }

    return {
      data: pIni.date,
      data_br: pIni.dateBR,
      dia_semana: pIni.weekdayName,
      horario: pIni.time,
      horario_fim: pFim.time,
      inicio_iso: check.inicioIso,
      fim_iso: check.fimIso,
      status: "livre",
      usa_override: check.motivosBloqueio.length > 0 && overrideBloqueio,
    };
  });
}
