import type { Transport } from '../transport'

export interface TrialRedeemed {
  /** When the trial ends (ISO date). */
  trialEndsAt: string
  /** The plan the trial unlocks (`basic`). */
  plan: string
}

/** Company sizes a trial request may give. */
export const COMPANY_SIZES = ['1', '2-10', '11-50', '51-200', '201-1000', '1000+'] as const
export type CompanySize = (typeof COMPANY_SIZES)[number]

export interface TrialRequestInput {
  /** The company, 2–160 characters. */
  company: string
  /** Its website, http or https. */
  website: string
  /** ISO 3166-1 alpha-2 country code, e.g. NL. */
  country: string
  companySize: CompanySize
  /** What you plan to test, 10–1,000 characters. */
  plan: string
}

/** The account's latest trial request: reviewed by the team, and a code once accepted. */
export interface TrialRequest {
  id: number
  status: 'processing' | 'accepted' | 'denied'
  company: string
  createdAt: string
  /** The trial code while it can still be redeemed (accepted requests only). */
  code: string | null
}

export class Trials {
  constructor(private readonly transport: Transport) {}

  /**
   * Asks the team for a trial code (free accounts that have not had a trial). The request is
   * reviewed; once accepted the code is emailed and shown by `myRequest`. Browser sign-in only.
   */
  request(input: TrialRequestInput): Promise<TrialRequest> {
    return this.transport.request('POST', '/trials/requests', { body: input, retry: 'never' })
  }

  /** The account's latest trial request, or null when it never asked. Browser sign-in only. */
  async myRequest(): Promise<TrialRequest | null> {
    const answer = await this.transport.request<{ request: TrialRequest | null }>('GET', '/trials/requests/mine')
    return answer.request ?? null
  }

  /**
   * Redeems a trial code: 7 days of the Basic plan. The server is forgiving about the shape:
   * `ZETTA-7KQ2-M9XD`, lower case, missing dashes, or a whole pasted `?trial=` link all work.
   * Browser sign-in only.
   */
  redeem(code: string): Promise<TrialRedeemed> {
    return this.transport.request('POST', '/trials/redeem', { body: { code }, retry: 'never' })
  }
}
