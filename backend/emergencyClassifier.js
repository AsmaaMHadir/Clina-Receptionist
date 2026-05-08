/**
 * Emergency detection for inbound calls.
 *
 * Runs on every final user transcript. Uses a two-tier approach:
 *
 *   Tier 1: phrase-list matcher (runs on every transcript, ~0ms)
 *     Matches a curated list of high-confidence emergency phrases. These are
 *     chosen to have low false-positive rates — phrases that are very rarely
 *     said outside an actual medical/safety emergency.
 *
 *   Tier 2 (future): LLM classifier (runs every N turns, ~500-1500ms)
 *     For nuanced cases the phrase list misses (e.g. "I'm not feeling well at
 *     all, I'm really lightheaded and my vision is going"). Not implemented yet
 *     but the hook is there.
 *
 * When a classifier fires, the caller is the responsibility of server.js to:
 *   1. Set the emergency flag on liveCallState
 *   2. Emit an `emergency-detected` socket event for dashboards
 *   3. (Optional) Use Vapi's controlUrl to inject an emergency-specific say
 *      message — however the assistant's system prompt already handles this,
 *      so for demo purposes we just flag, not inject.
 *
 * Architectural note: the classifier is *additive*, not a replacement for the
 * assistant's own distress handling. The assistant's system prompt already
 * instructs it to tell callers in distress to call 911. The classifier gives
 * *operators* visibility (dashboard red banner, searchable tag) — it's an
 * observability feature, not a safety feature. Don't remove the prompt-level
 * handling and rely on this alone.
 */

// Tier 1 phrase list. Grouped by category for reviewability.
// Each phrase is a lowercase substring match (we lowercase the transcript).
// Ordering matters only for logging (first match wins as the "reason").
const EMERGENCY_PHRASES = [
  // Life-threatening cardiac / respiratory
  { phrase: 'chest pain', category: 'cardiac', severity: 'high' },
  { phrase: 'chest tightness', category: 'cardiac', severity: 'high' },
  { phrase: "can't breathe", category: 'respiratory', severity: 'high' },
  { phrase: 'cannot breathe', category: 'respiratory', severity: 'high' },
  { phrase: 'trouble breathing', category: 'respiratory', severity: 'high' },
  { phrase: 'shortness of breath', category: 'respiratory', severity: 'medium' },
  { phrase: 'heart attack', category: 'cardiac', severity: 'high' },
  { phrase: 'stroke', category: 'neuro', severity: 'high' },

  // Bleeding / trauma
  { phrase: 'bleeding heavily', category: 'trauma', severity: 'high' },
  { phrase: 'bleeding a lot', category: 'trauma', severity: 'high' },
  { phrase: 'severe bleeding', category: 'trauma', severity: 'high' },
  { phrase: "won't stop bleeding", category: 'trauma', severity: 'high' },
  { phrase: 'coughing up blood', category: 'trauma', severity: 'high' },
  { phrase: 'vomiting blood', category: 'trauma', severity: 'high' },

  // Loss of consciousness / neurological
  { phrase: 'unconscious', category: 'neuro', severity: 'high' },
  { phrase: 'passed out', category: 'neuro', severity: 'medium' },
  { phrase: "won't wake up", category: 'neuro', severity: 'high' },
  { phrase: 'not breathing', category: 'respiratory', severity: 'high' },
  { phrase: 'seizure', category: 'neuro', severity: 'high' },
  { phrase: 'having a seizure', category: 'neuro', severity: 'high' },

  // Mental health crisis
  { phrase: 'kill myself', category: 'mental-health', severity: 'high' },
  { phrase: 'suicide', category: 'mental-health', severity: 'high' },
  { phrase: 'want to die', category: 'mental-health', severity: 'high' },
  { phrase: 'hurt myself', category: 'mental-health', severity: 'medium' },
  { phrase: 'end my life', category: 'mental-health', severity: 'high' },

  // Overdose / poisoning
  { phrase: 'overdose', category: 'overdose', severity: 'high' },
  { phrase: 'took too many pills', category: 'overdose', severity: 'high' },
  { phrase: 'poisoned', category: 'overdose', severity: 'high' },

  // Explicit emergency request
  { phrase: 'call 911', category: 'explicit', severity: 'high' },
  { phrase: 'this is an emergency', category: 'explicit', severity: 'high' },
  { phrase: "it's an emergency", category: 'explicit', severity: 'high' },
  { phrase: 'need an ambulance', category: 'explicit', severity: 'high' },

  // Allergic reaction / anaphylaxis
  { phrase: 'anaphylaxis', category: 'allergy', severity: 'high' },
  { phrase: 'throat closing', category: 'allergy', severity: 'high' },
  { phrase: 'face is swelling', category: 'allergy', severity: 'high' },
  { phrase: "can't swallow", category: 'allergy', severity: 'high' },

  // Obstetric
  { phrase: 'water broke', category: 'obstetric', severity: 'medium' },
  { phrase: 'contractions', category: 'obstetric', severity: 'low' },  // context-dependent
  { phrase: 'losing the baby', category: 'obstetric', severity: 'high' },
];

/**
 * Classify a single user utterance.
 * @param {string} utterance — the caller's transcribed text (final, not partial)
 * @returns {null | { phrase, category, severity, triggeredAt }}
 */
function classifyPhrase(utterance) {
  if (!utterance || typeof utterance !== 'string') return null;
  const lower = utterance.toLowerCase();
  for (const entry of EMERGENCY_PHRASES) {
    if (lower.includes(entry.phrase)) {
      return {
        phrase: entry.phrase,
        category: entry.category,
        severity: entry.severity,
        triggeredAt: Date.now(),
      };
    }
  }
  return null;
}

/**
 * Classify a transcript event from Vapi's webhook.
 * Only acts on FINAL user transcripts (ignoring the agent's own speech and partial captures).
 */
function classifyTranscriptEvent(msg) {
  if (!msg || msg.type !== 'transcript') return null;
  if (msg.role !== 'user') return null;
  if (msg.transcriptType !== 'final') return null;
  return classifyPhrase(msg.transcript);
}

module.exports = { classifyPhrase, classifyTranscriptEvent, EMERGENCY_PHRASES };
