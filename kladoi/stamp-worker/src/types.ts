/**
 * Type definitions for the stamp worker
 */

/**
 * Cloudflare Worker environment bindings
 */
export interface Env {
  /** Klados agent ID (registered in Arke) */
  AGENT_ID: string;

  /** Agent version for logging */
  AGENT_VERSION: string;

  /** Arke agent API key (secret) */
  ARKE_AGENT_KEY: string;

  /** Verification token for Arke endpoint verification (secret, set during registration) */
  VERIFICATION_TOKEN?: string;

  /** Agent ID for verification (secret, set during initial registration before AGENT_ID is configured) */
  ARKE_VERIFY_AGENT_ID?: string;
}

/**
 * Properties that can exist on the target entity
 */
export interface TargetProperties {
  /** Original title */
  title?: string;

  /** Any existing properties */
  [key: string]: unknown;
}

/**
 * Properties added by the stamp
 */
export interface StampProperties {
  /** When the stamp was applied */
  stamped_at: string;

  /** Which klados applied the stamp */
  stamped_by: string;

  /** The stamp message */
  stamp_message: string;
}
