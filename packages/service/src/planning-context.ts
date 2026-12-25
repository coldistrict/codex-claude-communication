import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { effectivePlanning, councilSummary, assessConditions, PLANNING_FILE_BUDGET_BYTES, reviewsForDocument, type GoalPacket, type PlanningEvidence, type RunProjection } from '@collab/contracts';
import { redactSecrets } from '@collab/security';

const AUTOMATIC_README_BYTES = 64_000;
const PREVIOUS_ANSWER_BYTES = 64_000;

export function assertPlanningContextPath(local: string): void {
  if (local.startsWith(`..${sep}`) || local === '..' || isAbsolute(local) ||
    /(^|[/\\])(\.env[^/]*|credentials[^/]*|auth\.json|.*\.(pem|key))$/i.test(local)) {
    throw new Error('CONTEXT_PATH_FORBIDDEN');
  }
}

/** Fixed evidence packet shared by both models. No provider receives filesystem tools. */
export function collectPlanningContext(goal: GoalPacket, previous?: RunProjection): { context: PlanningEvidence[]; notes: string[] } {
  const context: PlanningEvidence[] = [];
  const notes = ['Sources are read-only snapshots. No shell commands or web research run in the planning path. Claims beyond these sources must be marked as assumptions, inferences, or unsupported.'];
  const root = goal.projectContext;
  const add = (source: string, content: string, status: PlanningEvidence['status']) => {
    const safe = redactSecrets(content);
    context.push({ id: `E${context.length + 1}`, source, content: safe, sha256: createHash('sha256').update(safe).digest('hex'), status });
  };
  add('User brief and constraints', [goal.goal, ...goal.constraints].join('\n'), 'supplied');
  if (goal.continuation) {
    const planning = previous && effectivePlanning(previous);
    const doc = planning?.documents.at(-1);
    if (!previous?.completedAt || !previous.goal || previous.runId !== goal.continuation.runId ||
        !planning || !doc || doc.revision !== goal.continuation.revision) throw new Error('PROJECT_ANSWER_UNAVAILABLE');
    // Carry the verdict on this exact answer. Never include prior files, prompts
    // or a chain of earlier answers, or make past requirements binding again.
    const reviews = reviewsForDocument(planning, doc);
    const conditions = assessConditions(previous.goal.completionEvidence, doc, reviews, true);
    const content = [
      doc.title, doc.body, ...doc.assumptions, ...doc.nextSteps,
      ...new Set([...doc.unresolved, ...planning.issues]),
      `Earlier result: ${previous.state}. Agreement: ${planning.agreement}. Fulfillment: ${planning.fulfillment}.`,
      ...(previous.council ? [councilSummary(previous)] : []),
      ...conditions.map(c => `Earlier requirement: ${c.condition} — ${c.status}. ${c.reason}`),
      ...reviews.flatMap(r => [
        `${r.reviewer} review: ${r.verdict}. ${r.rationale}`,
        ...r.objections.map(o => `${r.reviewer} (${o.severity}): ${o.issue} Suggested correction: ${o.correction}`),
      ]),
    ].join('\n');
    if (Buffer.byteLength(content) > PREVIOUS_ANSWER_BYTES) throw new Error('PROJECT_ANSWER_TOO_LARGE');
    add('Earlier answer · revision ' + doc.number + ' (unverified context)', content, 'supplied');
    notes.push('The earlier answer, requirements and review are background. Assess this task against its own brief and required conditions.');
  }
  if (!root) return { context, notes };
  const names = readdirSync(root).filter(n => !n.startsWith('.') && !['node_modules','vendor','dist','build'].includes(n));
  add('Selected project: top-level inventory', names.slice(0, 100).join('\n'), 'observed');
  if (names.length > 100) notes.push('The top-level inventory is limited to the first 100 names.');
  const attachments = new Map(goal.attachments?.map(a => [a.path, a]));
  const readmes = names.filter(n => /^readme(\.(md|txt))?$/i.test(n));
  const selected = new Set([...attachments.keys(), ...readmes]);
  let total = 0;
  for (const name of selected) {
    const path = isAbsolute(name) ? name : resolve(root, name);
    const local = relative(root, path);
    assertPlanningContextPath(local);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || realpathSync(path) !== path || !stat.isFile()) throw new Error('CONTEXT_SYMLINK_OR_NOT_FILE');
    const label = redactSecrets(local);
    const attached = attachments.get(name);
    // Validate explicit selections even if the packet has no room for their contents.
    const fileLimit = attached ? PLANNING_FILE_BUDGET_BYTES : AUTOMATIC_README_BYTES;
    const bytes = stat.size <= fileLimit ? readFileSync(path) : null;
    if (attached && (attached.size !== stat.size ||
      (bytes && createHash('sha256').update(bytes).digest('hex') !== attached.sha256))) {
      throw new Error(`CONTEXT_CHANGED:${label}`);
    }
    if (!bytes || bytes.length > fileLimit || total + bytes.length > PLANNING_FILE_BUDGET_BYTES) {
      notes.push(`Source omitted because it exceeds the context budget: ${label}`);
      continue;
    }
    if (bytes.includes(0) || !isUtf8(bytes)) {
      notes.push(`Binary source omitted: ${label}`);
      continue;
    }
    total += bytes.length;
    add(label, bytes.toString('utf8'), 'observed');
  }
  return { context, notes };
}
