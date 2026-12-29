export const PROPERTY_TYPES = ['apartment', 'house', 'cottage'] as const

export type PropertyType = typeof PROPERTY_TYPES[number]
