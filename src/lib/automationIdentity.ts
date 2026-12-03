/**
 * The automated-support identity. It is a system pseudo-operator (isSystem: true): it can
 * be a ticket's assignee and the actor of audited operations, but it can't sign in, isn't
 * listed with staff, and is never presented as a person. A shared constant so the event,
 * resolution and automation services agree without importing each other.
 */
export const AUTOMATION_NAME = "Automated Support";
export const AUTOMATION_USERNAME = "automation.support";
