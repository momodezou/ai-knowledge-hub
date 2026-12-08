import type { StatisticsActivity, StatisticsOverview } from '@ai-knowledge-hub/shared'
import { http } from '@/api/http'
import type { ApiResponse } from '@/types/http'

export async function getOverview(signal: AbortSignal) {
  const { data } = await http.get<ApiResponse<StatisticsOverview>>('/stats/overview', { signal })
  return data.data
}

export async function getActivity(signal: AbortSignal, dates?: Pick<StatisticsActivity, 'from' | 'to'>) {
  const { data } = await http.get<ApiResponse<StatisticsActivity>>('/stats/activity', { signal, params: dates })
  return data.data
}
