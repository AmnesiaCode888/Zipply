export const AGENT_PROFILES = [
  { id: 'zipply', name: 'Zipply' },
  { id: 'zipply-test', name: 'Zipply Test' }
] as const

export type AgentProfileId = typeof AGENT_PROFILES[number]['id']

export function isAgentProfileId(value: unknown): value is AgentProfileId {
  return AGENT_PROFILES.some(profile => profile.id === value)
}
