import { declareDiscoveryExtension } from '@x402/extensions/bazaar'
import { logger } from '../middleware/logger'

/**
 * Bazaar discovery is kept on testnet only. The Bazaar-enabled facilitators
 * listed by Stellar (Vellar, Rail402) are community-run and not independently
 * audited, so mainnet deployments do not advertise discovery metadata.
 */
export const BAZAAR_DISCOVERY_NETWORK = 'stellar:testnet'

export const PROPERTY_SEARCH_ROUTE = 'GET /api/v1/properties/search'
export const PROPERTY_AVAILABILITY_ROUTE = 'GET /api/v1/properties/:id/availability'
export const APARTMENT_LIST_ROUTE = 'GET /api/apartments'
export const APARTMENT_DETAIL_ROUTE = 'GET /api/apartments/:id'
export const ESCROW_INITIALIZE_ROUTE = 'POST /api/escrows/initialize'

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
const USDC_AMOUNT_PATTERN = '^(?:0|[1-9]\\d*)(?:\\.\\d{1,2})?$'

export interface X402RouteDiscoveryMetadata {
  description: string
  mimeType: string
  serviceName: string
  tags: string[]
  extensions?: Record<string, unknown>
}

export function isBazaarDiscoveryEnabled(network: string): boolean {
  return network === BAZAAR_DISCOVERY_NETWORK
}

function safeDiscoveryExtension(
  route: string,
  build: () => Record<string, unknown>
): Record<string, unknown> | undefined {
  try {
    return build()
  } catch (error) {
    // Discovery metadata is optional: a catalog failure must never prevent
    // the route from serving x402 challenges or payments.
    logger.warn('x402.bazaar_discovery_disabled', { route, error })
    return undefined
  }
}

/**
 * Parses X402_PUBLIC_BASE_URL. Returns undefined when it is unset or blank.
 * Throws when the value is set but is not an absolute http(s) URL.
 */
export function parseX402PublicBaseUrl(raw?: string): URL | undefined {
  const value = raw?.trim()
  if (!value) return undefined

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(
      `[x402] Invalid X402_PUBLIC_BASE_URL '${value}'. Must be an absolute http(s) URL.`
    )
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(
      `[x402] Invalid X402_PUBLIC_BASE_URL '${value}'. Must use http or https.`
    )
  }
  return parsed
}

/** Public base URL configured for advertised x402 resource URLs, if any. */
export function getX402PublicBaseUrl(): URL | undefined {
  return parseX402PublicBaseUrl(process.env.X402_PUBLIC_BASE_URL)
}

/** Route metadata for GET /api/v1/properties/search. */
export function propertySearchRouteMetadata(network: string): X402RouteDiscoveryMetadata {
  const extension = isBazaarDiscoveryEnabled(network)
    ? safeDiscoveryExtension(PROPERTY_SEARCH_ROUTE, () =>
        declareDiscoveryExtension({
          input: {
            check_in: '2027-03-10',
            check_out: '2027-03-15',
            guests: 2,
            location: 'San Juan',
            min_bedrooms: 1,
            max_price: '100.00',
            page: 1,
            limit: 20,
          },
          inputSchema: {
            type: 'object',
            properties: {
              check_in: {
                type: 'string',
                pattern: '^\\d{4}-\\d{2}-\\d{2}$',
                description: 'Check-in date in YYYY-MM-DD format (must be in the future)',
              },
              check_out: {
                type: 'string',
                pattern: '^\\d{4}-\\d{2}-\\d{2}$',
                description: 'Check-out date in YYYY-MM-DD format (after check_in)',
              },
              guests: {
                type: 'integer',
                minimum: 1,
                maximum: 2147483647,
                description: 'Number of guests',
              },
              location: {
                type: 'string',
                description: 'Optional location text filter',
              },
              min_bedrooms: {
                type: 'integer',
                minimum: 1,
                maximum: 2147483647,
                description: 'Optional minimum number of bedrooms',
              },
              max_price: {
                type: 'string',
                pattern: USDC_AMOUNT_PATTERN,
                description: 'Optional maximum nightly price in USDC',
              },
              page: {
                type: 'integer',
                minimum: 1,
                description: 'Page number (default 1)',
              },
              limit: {
                type: 'integer',
                minimum: 1,
                maximum: 50,
                description: 'Results per page (default 20, maximum 50)',
              },
            },
            required: ['check_in', 'check_out', 'guests'],
          },
          output: {
            example: {
              properties: [
                {
                  id: '11111111-1111-4111-8111-111111111111',
                  name: 'Bay View Apartment',
                  description: 'Quiet two-bedroom apartment near the beach',
                  address: { city: 'San Juan' },
                  bedrooms: 2,
                  max_guests: 4,
                  available: true,
                  nights: 5,
                  nightly_price: '30.00',
                  total: '150.00',
                  deposit: '45.00',
                  asset: 'USDC',
                },
              ],
              page: 1,
              limit: 20,
              has_more: false,
            },
          },
        })
      )
    : undefined

  return {
    description: 'Search SafeTrust property listings and get USDC quotes for a stay',
    mimeType: 'application/json',
    serviceName: 'SafeTrust',
    tags: ['travel', 'real-estate', 'property-search'],
    ...(extension ? { extensions: extension } : {}),
  }
}

/** Route metadata for GET /api/v1/properties/:id/availability. */
export function propertyAvailabilityRouteMetadata(network: string): X402RouteDiscoveryMetadata {
  const extension = isBazaarDiscoveryEnabled(network)
    ? safeDiscoveryExtension(PROPERTY_AVAILABILITY_ROUTE, () =>
        declareDiscoveryExtension({
          input: {
            check_in: '2027-03-10',
            check_out: '2027-03-15',
            guests: 2,
          },
          inputSchema: {
            type: 'object',
            properties: {
              check_in: {
                type: 'string',
                pattern: '^\\d{4}-\\d{2}-\\d{2}$',
                description: 'Check-in date in YYYY-MM-DD format (must be in the future)',
              },
              check_out: {
                type: 'string',
                pattern: '^\\d{4}-\\d{2}-\\d{2}$',
                description: 'Check-out date in YYYY-MM-DD format (after check_in)',
              },
              guests: {
                type: 'integer',
                minimum: 1,
                maximum: 2147483647,
                description: 'Number of guests',
              },
            },
            required: ['check_in', 'check_out', 'guests'],
          },
          pathParamsSchema: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                pattern: UUID_PATTERN,
                description: 'Property UUID',
              },
            },
            required: ['id'],
          },
          output: {
            example: {
              property_id: '11111111-1111-4111-8111-111111111111',
              available: true,
              nights: 5,
              nightly_price: '30.00',
              total: '150.00',
              deposit: '45.00',
              asset: 'USDC',
            },
          },
        })
      )
    : undefined

  return {
    description: 'Check SafeTrust property availability for a date range and get a USDC quote',
    mimeType: 'application/json',
    serviceName: 'SafeTrust',
    tags: ['travel', 'real-estate', 'availability'],
    ...(extension ? { extensions: extension } : {}),
  }
}

/** Route metadata for POST /api/escrows/initialize. */
export function escrowInitializeRouteMetadata(network: string): X402RouteDiscoveryMetadata {
  const extension = isBazaarDiscoveryEnabled(network)
    ? safeDiscoveryExtension(ESCROW_INITIALIZE_ROUTE, () =>
        declareDiscoveryExtension({
          bodyType: 'json',
          input: {
            contract_id: 'CAATN5DTEST000000000000000000000000000000000000000000001',
            marker: 'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57',
            approver: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ',
            releaser: 'GD5JPEHGGTDTK2N7OMDDCOW3DPO5KSFWACYWNYZNNOXD2UC7LQ4DHXMM',
            amount: 100,
            escrow_type: 'single_release',
            asset_code: 'USDC',
            reservation_id: '84c8a29b-7341-47d3-9fa1-0fa19bf3e810',
          },
          inputSchema: {
            type: 'object',
            properties: {
              contract_id: {
                type: 'string',
                description: 'Trustless Work escrow contract identifier',
              },
              marker: {
                type: 'string',
                description: 'Stellar address of the service provider (marker role)',
              },
              approver: {
                type: 'string',
                description: 'Stellar address of the guest (approver role)',
              },
              releaser: {
                type: 'string',
                description: 'Stellar address of the SafeTrust release signer',
              },
              amount: {
                type: 'number',
                exclusiveMinimum: 0,
                description: 'Escrow amount in the escrow asset',
              },
              escrow_type: {
                type: 'string',
                enum: ['single_release', 'multi_release'],
                description: 'Trustless Work escrow type',
              },
              asset_code: {
                type: 'string',
                description: 'Escrow asset code (default USDC)',
              },
              reservation_id: {
                type: 'string',
                pattern: UUID_PATTERN,
                description: 'Reservation UUID associated with the escrow',
              },
            },
            required: [
              'contract_id',
              'marker',
              'approver',
              'releaser',
              'amount',
              'escrow_type',
              'reservation_id',
            ],
          },
          output: {
            example: { success: true },
          },
        })
      )
    : undefined

  return {
    description:
      'Initialize a SafeTrust escrow (requires a guest session; paid with an x402 booking fee)',
    mimeType: 'application/json',
    serviceName: 'SafeTrust',
    tags: ['escrow', 'real-estate', 'stellar'],
    ...(extension ? { extensions: extension } : {}),
  }
}

/**
 * Records the facilitator's catalog outcome for the bazaar extension. Both
 * Vellar (cataloged/reason) and Rail402 (status/code/rejectedReason) shapes
 * are logged. Logging failures are swallowed so settlement and responses are
 * never affected.
 */
export function logX402ExtensionOutcome(result: unknown): void {
  try {
    if (!result || typeof result !== 'object') return
    const extensionResponses = (result as { extensionResponses?: unknown }).extensionResponses
    if (
      !extensionResponses ||
      typeof extensionResponses !== 'object' ||
      Array.isArray(extensionResponses)
    ) {
      return
    }

    const bazaar = (extensionResponses as Record<string, unknown>).bazaar
    if (bazaar && typeof bazaar === 'object' && !Array.isArray(bazaar)) {
      const outcome = bazaar as Record<string, unknown>
      const rejected = outcome.status === 'rejected' || outcome.cataloged === false
      if (rejected) {
        logger.warn('x402.bazaar_catalog_rejected', {
          code: outcome.code,
          rejectedReason: outcome.rejectedReason,
          reason: outcome.reason,
          cataloged: outcome.cataloged,
        })
      } else {
        logger.info('x402.bazaar_catalog_outcome', {
          status: outcome.status,
          code: outcome.code,
          cataloged: outcome.cataloged,
          listingId: outcome.listingId,
          reason: outcome.reason,
        })
      }
      return
    }

    logger.info('x402.extension_responses', { extensionResponses })
  } catch {
    // Catalog outcome logging must never block a payment or a response.
  }
}
