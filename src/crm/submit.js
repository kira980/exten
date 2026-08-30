/**
 * Deciding what happened after the Save button was clicked.
 *
 * Pure module — the content script reports facts about the page it landed on,
 * and this turns them into a verdict, so the rule is unit tested rather than
 * buried in DOM code.
 *
 * ClinicLicks saves with a full form post: a success navigates away from
 * /patient/new/, while a validation failure re-renders the same page with
 * ASP.NET's .input-validation-error / .field-validation-error markers. So the
 * URL is the primary signal and the error markers override it.
 */

/**
 * @param {{url:string, errors:string[], successPresent:boolean, formPresent:boolean}} page
 * @param {{form?:Object, newPatientUrl?:string}} config
 * @returns {{status:'saved'|'rejected'|'unconfirmed', reason:string, errors:string[]}}
 */
export function classifySubmitResult(page, config = {}) {
  const form = config.form ?? {};
  const errors = page?.errors ?? [];

  if (errors.length) {
    return {
      status: 'rejected',
      errors,
      reason: `The CRM rejected the form: ${errors.join(' · ')}`
    };
  }

  if (form.successSelector && page?.successPresent) {
    return { status: 'saved', errors: [], reason: 'The CRM showed its success marker.' };
  }

  const pattern = form.formUrlPattern ?? formPatternFrom(config.newPatientUrl);
  if (pattern && page?.url && !page.url.includes(pattern)) {
    return {
      status: 'saved',
      errors: [],
      reason: `The CRM left the new-patient page (now at ${page.url}).`
    };
  }

  // Still on the form with nothing to explain why. Never call this a success:
  // saying "created" for a patient that was not created is worse than asking.
  return {
    status: 'unconfirmed',
    errors: [],
    reason: `Saved, but the CRM stayed on ${page?.url ?? 'the form'} with no error shown. Check the patient in the CRM before re-running this email.`
  };
}

/** "…/albtof/patient/new/{guid}" -> "/patient/new/" */
export function formPatternFrom(newPatientUrl) {
  const m = String(newPatientUrl ?? '').match(/(\/[^/]+\/new\/)/);
  return m ? m[1] : null;
}

/**
 * Whether a fill is allowed to click Save.
 *
 * Three independent conditions must all hold, so no single wrong setting can
 * cause an unintended save: not a dry run, autoSubmit explicitly on, and a
 * submit selector actually configured.
 */
export function shouldSubmit(config = {}, { dryRun = false } = {}) {
  if (dryRun) return { submit: false, reason: 'Dry run: the form is filled but never saved.' };
  if (!config.autoSubmit) return { submit: false, reason: 'autoSubmit is off: the form is filled but not saved.' };
  if (!config.form?.submitSelector) {
    return { submit: false, reason: 'No submit selector is configured, so the form was filled but not saved.' };
  }
  return { submit: true, reason: 'Saving.' };
}
