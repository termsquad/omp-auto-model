// These are the only risk labels eligible for the optional judge excerpt.
export const riskLabels = ["shared references", "state isolation", "duplicate effects",
  "response ordering", "shared cancellation", "atomic changes", "concurrent writes"] as const;
export type TaskRisk = typeof riskLabels[number];

const scope = /\b(?:sessions?|sesiones?|sesi[oó]n|users?|usuarios?|tenants?|clientes?|instances?|instancias?|requests?|solicitudes?|workers?)\b/i;
const state = /\b(?:state|estado|cache[sd]?|cach[ée]s?|data|datos|responses?|respuestas?|store|almac[eé]n|preferences|preferencias)\b/i;
const separation = /\b(?:isolat(?:e[ds]?|ion|ing)|a[ií]sla\w*|separat\w*|separad[oa]s?|independent\w*|independiente\w*|leak\w*|filtrarse|share[ds]? (?:(?:any |the )?(?:state|cache|data|responses?)|between|across)|compart\w* (?:(?:el )?(?:estado|datos|cach[ée])|entre)|per[- ](?:session|tenant|user|request)|por (?:sesi[oó]n|usuario|cliente|instancia))\b/i;
const mutation = /\b(?:mutat\w*|mutar|mutaci[oó]n(?:es)?|modific\w*|modify\w*|editing|alter\w*|cambi\w*|writ\w* to|changes?|changing)\b/i;
const returned = /\b(?:returned|results?|outputs?|nested|resultados?|devuelt[oa]s?|salidas?|anidad[oa]s?)\b/i;
const otherView = /\b(?:original\w*|previous|prior|later|future|subsequent|other calls?|shared|anterior(?:es)?|posterior(?:es)?|previ[oa]s?|futur[oa]s?|otras? llamadas?|compartid[oa]s?)\b/i;
const copying = /\b(?:deep (?:copy|copies|clon\w*)|defensive cop(?:y|ies)|copias? (?:profundas?|defensivas?)|shared (?:mutable )?references?|compartir referencias?|referencias? compartidas?|aliasing)\b/i;
// Combining nested values can mutate the input through a shallow outer copy.
const combine = /\b(?:merge|merging|combine|coalesce|consolidate|fusi[oó]n\w*|combina\w*|uniendo|unir|unirlos|consolida\w*)\b/i;
const structured = /\b(?:pairs?|tuples?|ranges?|intervals?|nested|objects?|matri(?:x|ces)|pares|tuplas?|rangos?|intervalos?|anidad[ao]s?|objetos?|matriz|matrices)\b/i;
const preserveInput = /\b(?:(?:without|never|do not|must not|don['’]t) (?:mutat\w*|modify\w*|chang\w*)|(?:frozen|immutable) (?:inputs?|arrays?|objects?)|(?:no|sin) (?:modifi[qc]\w*|mut\w*|cambi\w*)|entradas? (?:inmutables?|congeladas?))\b/i;
const repeated = /\b(?:retr(?:y|ied|ies|ying)|reintenta\w*|reintentos?|duplicat\w*|duplicad[oa]s?|twice|dos veces|redelivery|replays?)\b/i;
const effect = /\b(?:send(?:ing|s)?|deliver(?:y|ies|s|ing)?|charg(?:e[sd]?|ing)|publish\w*|persist\w*|commits?|database writes?|writes? to|envi\w*|env[ií]os?|cobr\w*|publica\w*|escrituras?|notificaci[oó]n(?:es)?|duplicate side effects?|duplicar efectos secundarios)\b/i;
const once = /\b(?:idempoten\w*|exactly once|una sola vez|at most once)\b/i;
const external = /\b(?:payments?|pagos?|refunds?|reembolsos?|webhooks?|messages?|mensajes?|emails?|correos?|events?|eventos?|transactions?|transacciones?|orders?|pedidos?)\b/i;
const preventDuplicates = /\b(?:(?:prevent|avoid|reject|block|no) duplicate|(?:evita\w*|impide|sin) (?:\w+ )?duplicad[oa]s?)\b/i;

const responses = /\b(?:responses?|results?|requests?|respuestas?|resultados?|solicitud(?:es)?|petici[oó]n(?:es)?)\b/i;
const lateness = /\b(?:out[- ]of[- ]order|reverse order|later?|stale|older|outdated|fuera de orden|tard[ií][oa]s?|obsolet[ao]s?|desactualizad[ao]s?)\b/i;
const prior = /\b(?:old|prior|previous|antigu[ao]s?|previ[ao]s?|anterior(?:es)?)\b/i;
const completion = /\b(?:arriv\w*|finish\w*|complet\w*|resolv\w*|lleg\w*|termin\w*|finaliz\w*)\b/i;
const precedence = /\b(?:latest|newer|most recent|supersed\w*|overwrite\w*|discard|ignore|[uú]ltim[ao]s?|m[aá]s recientes?|sobrescrib\w*|descarta\w*|ignora\w*)\b/i;
const cancellation = /\b(?:cancel(?:s|l?ing|l?ed|lation|ar|aci[oó]n)?|abort\w*|disconnect\w*|desconect\w*)\b/i;
const participants = /\b(?:subscribers?|waiters?|listeners?|consumers?|clients?|suscriptor(?:es)?|consumidor(?:es)?|clientes?|oyentes?)\b/i;
const sharedWork = /\b(?:shared|in[- ]flight|others?|last|multiple|remaining|compartid[oa]s?|dem[aá]s|otros?|[uú]ltim[oa]s?|varios?)\b/i;
const batch = /\b(?:batch(?:es)?|transfers?|writes?|updates?|transactions?|changes?|lotes?|transferencias?|escrituras?|actualizaci[oó]n(?:es)?|cambios?|transacci[oó]n(?:es)?)\b/i;
const allOrNothing = /\b(?:atomic|all or nothing|all (?:\w+ )?or none|roll ?back|rolls back|no partial|at[oó]mic[ao]s?|revierte|revertir|sin cambios parciales|ning[uú]n cambio parcial|todo o nada)\b/i;
const contention = /\b(?:concurrent\w*|simultaneous\w*|competing|simult[aá]ne[ao]s?|en paralelo)\b/i;
const writes = /\b(?:writes?|writers?|updates?|bookings?|reservations?|purchases?|increments?|escrituras?|actualizaciones|reservas?|compras?|incrementos?)\b/i;
const versionGuard = /\b(?:compare[- ]and[- ]swap|optimistic lock\w*|lost updates?|bloqueo optimista|actualizaciones perdidas|sobreventa)\b/i;
const presentation = /\b(?:formatter|parser|dashboard|report|histogram|log viewer|table|view|panel|filter|counter|formateador|analizador|informe|resumen|tabla|vista|filtro|contador) (?:for|of|about|showing|listing|to display|that (?:counts?|displays?|lists?|shows?)|de|para|que (?:cuenta|enumera|muestra))\b/i;
const safeguard = /\b(?:prevent|ensure|must|never|avoid|guarantee|discard|ignore|isolate|evita\w*|imped\w*|deben?|garantiza\w*|nunca|descarta\w*|ignora\w*|a[ií]sla\w*)\b/i;
const clause = /[.;\n]+|\b(?:and|then|y|luego)\s+(?=(?:also |tambi[eé]n )?(?:implementa?|add|añade|build|verify|verifica|prevent|evita)\b)/i;
// Match counting as an instruction, not a balance in a bank account ("cuenta").
const counting = /(?:^|[.;\n]|\b(?:that|to|que|para)\b)\s*(?:counts?|tally|summarize|cuenta|contar|resume)\b/i;
const readOnly = /\b(?:no side effects?|without side effects?|sin efectos secundarios|read[- ]only|solo lectura)\b/i;

export function taskRisks(text: string): readonly TaskRisk[] | undefined {
  // Reporting on an operation is not performing it. Keep separate requirements,
  // including constraints on the report itself (e.g. discard stale responses).
  if (presentation.test(text) || counting.test(text)) {
    text = text.split(clause).filter(part => safeguard.test(part) ||
      (!presentation.test(part) && !counting.test(part))).join(" ");
  }
  let risks: TaskRisk[] | undefined;
  function add(risk: TaskRisk) { (risks ??= []).push(risk); }
  if (cancellation.test(text) && participants.test(text) && sharedWork.test(text)) add("shared cancellation");
  // An old response schema is not a late response. Look for an actual arrival.
  if (responses.test(text) && precedence.test(text) && (lateness.test(text) ||
      (prior.test(text) && completion.test(text)))) add("response ordering");
  if (allOrNothing.test(text) && batch.test(text)) add("atomic changes");
  if (versionGuard.test(text) || (contention.test(text) && writes.test(text))) add("concurrent writes");
  if (scope.test(text) && state.test(text) && separation.test(text)) add("state isolation");
  if (copying.test(text) || (mutation.test(text) && returned.test(text) && otherView.test(text)) ||
      (combine.test(text) && structured.test(text) && preserveInput.test(text))) add("shared references");
  const exactlyOnce = once.test(text);
  if ((exactlyOnce || repeated.test(text)) && !readOnly.test(text) &&
      (effect.test(text) || (external.test(text) && (exactlyOnce || preventDuplicates.test(text))))) add("duplicate effects");
  return risks;
}
