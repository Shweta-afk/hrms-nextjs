import type { Metadata } from 'next'
import Assistant from '@/views/Assistant'

export const metadata: Metadata = { title: 'Team assistant' }

export default function AssistantPage() {
  return <Assistant />
}
