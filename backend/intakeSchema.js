/**
 * JSON Schema for Vapi's `analysisPlan.structuredDataPlan`.
 *
 * Vapi runs an LLM post-call that extracts these fields from the conversation
 * transcript. Results land in `call.artifact.structuredData` and are surfaced
 * on the dashboard as a pre-filled intake form.
 *
 * Field-selection rationale: every field here has either (a) immediate clinical
 * operational value, or (b) is a sales moment during the demo ("it already
 * filled the form"). Don't add fields just because they're askable — each one
 * you add is one more LLM parse the extraction has to do correctly.
 *
 * When adding fields, ALWAYS provide a clear description — the description is
 * what the extraction LLM reads to decide what to put in the field. Vague
 * descriptions produce vague extractions.
 */

const INTAKE_SCHEMA = {
  type: 'object',
  properties: {
    patientName: {
      type: 'string',
      description: 'Full name of the patient (the person the appointment is for, not necessarily the caller). Use the spelling the caller confirmed. Empty string if not captured.',
    },
    dateOfBirth: {
      type: 'string',
      description: 'Date of birth in YYYY-MM-DD format if captured. Empty string if not captured.',
    },
    phoneNumber: {
      type: 'string',
      description: 'Best contact phone number in E.164 format (+countrycode...) if captured. Empty string if not captured.',
    },
    email: {
      type: 'string',
      description: 'Email address if captured. Empty string if not captured.',
    },
    isNewPatient: {
      type: 'boolean',
      description: 'True if this was a new patient being created during the call; false if an existing patient record was found.',
    },
    reasonForVisit: {
      type: 'string',
      description: 'A concise description of why the patient called or what they want addressed. E.g. "follow-up on skin rash", "annual physical", "prescription refill request".',
    },
    symptoms: {
      type: 'array',
      items: { type: 'string' },
      description: 'Specific symptoms the patient mentioned, as short noun phrases. E.g. ["persistent cough", "fever 101F", "fatigue"]. Empty array if none.',
    },
    specialty: {
      type: 'string',
      enum: [
        'general-practice',
        'dermatology',
        'obgyn',
        'pediatrics',
        'cardiology',
        'orthopedics',
        'mental-health',
        'physical-therapy',
        'other',
        'unknown',
      ],
      description: 'Medical specialty the patient is asking about. Use "unknown" if not mentioned, "other" if specialty is named but not in the enum.',
    },
    appointmentAction: {
      type: 'string',
      enum: ['book', 'reschedule', 'cancel', 'info-only', 'other'],
      description: 'The primary action the call was about. "book" = new appointment, "info-only" = question answered without booking.',
    },
    preferredDate: {
      type: 'string',
      description: 'The specific date the appointment was booked for (or requested) in YYYY-MM-DD format. Empty string if not applicable.',
    },
    preferredTime: {
      type: 'string',
      description: 'The specific time in HH:MM 24-hour format. Empty string if not applicable.',
    },
    urgency: {
      type: 'string',
      enum: ['routine', 'urgent', 'emergency', 'unknown'],
      description: '"emergency" for medical distress requiring immediate care, "urgent" for same-day or next-day concern, "routine" for normal scheduling, "unknown" if not assessable.',
    },
    insuranceProvider: {
      type: 'string',
      description: 'Name of insurance provider if mentioned. Empty string if not captured.',
    },
    allergies: {
      type: 'array',
      items: { type: 'string' },
      description: 'Any allergies the patient mentioned, especially drug allergies. Empty array if none mentioned.',
    },
    medications: {
      type: 'array',
      items: { type: 'string' },
      description: 'Current medications the patient mentioned. Empty array if none mentioned.',
    },
    followUpRequired: {
      type: 'boolean',
      description: 'True if the call concluded with something that needs human follow-up (escalation, missing info, complex request); false if fully handled by the agent.',
    },
    callOutcomeNotes: {
      type: 'string',
      description: 'One-to-two sentence operational summary of how the call ended, written from the clinic-staff perspective — what was accomplished and what (if anything) still needs attention.',
    },
  },
  // Nothing is "required" because any field could be unknown depending on the
  // call — we want the extraction to complete with partial data rather than
  // fail. Empty-string / empty-array defaults per field handle the absence case.
  required: [],
};

const STRUCTURED_DATA_PROMPT = `You are analyzing the transcript of a call between a caller and a clinical voice receptionist agent. Extract the fields defined by the schema based on what was explicitly said during the call.

Important rules:
- Use ONLY information actually stated in the call. Do not infer or guess.
- If a field was not discussed or the answer is unclear, use an empty string for strings, an empty array for arrays, and null/false for booleans.
- For patientName, use the spelling the caller confirmed (the agent should have done a spell-back loop — use the final confirmed spelling).
- For dateOfBirth, convert spoken dates like "March fifteenth nineteen-eighty" to "1980-03-15".
- For appointmentAction, pick the single primary intent. If the call had multiple threads, pick the one that dominated.
- For urgency: "emergency" means the caller mentioned medical distress (chest pain, bleeding, not breathing, suicidal ideation, etc.). "urgent" means same-day concern. Otherwise "routine" or "unknown".
- Output must strictly conform to the JSON schema. No extra fields.`;

const ANALYSIS_PLAN = {
  structuredDataPlan: {
    enabled: true,
    schema: INTAKE_SCHEMA,
    messages: [
      {
        role: 'system',
        content: STRUCTURED_DATA_PROMPT,
      },
    ],
  },
  // Keep Vapi's default summary + successEvaluation plans untouched — we want
  // those too. By only specifying structuredDataPlan, other sub-plans keep
  // their current config.
};

module.exports = { INTAKE_SCHEMA, STRUCTURED_DATA_PROMPT, ANALYSIS_PLAN };
