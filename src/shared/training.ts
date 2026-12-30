export type TrainingAction = 'read' | 'enable' | 'disable' | 'delete'
export type TrainingPreference = {
  enabled: boolean
  policy: number
  revision: number
  since: number
  owner: string
}
