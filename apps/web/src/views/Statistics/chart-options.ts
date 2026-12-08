import type { StatisticsActivity, StatisticsOverview } from '@ai-knowledge-hub/shared'
import type { EChartsCoreOption } from 'echarts/core'
import { statusLabel } from '@/views/Documents/document-status'

export function activityOption(items: StatisticsActivity['items'], series: 'line' | 'bar'): EChartsCoreOption {
  const values = items.map(item => series === 'line' ? item.questionCount : item.newDocumentCount)
  return {
    color: [series === 'line' ? '#29634c' : '#697e9d'],
    grid: { top: 12, right: 14, bottom: 32, left: 40 },
    tooltip: { trigger: 'axis' },
    xAxis: { type: 'category', data: items.map(item => item.date.slice(5)) },
    yAxis: { type: 'value', minInterval: 1 },
    series: [{ type: series, data: values }],
  }
}

export function statusOption(counts: StatisticsOverview['documentStatusCounts']): EChartsCoreOption {
  return {
    color: ['#8893a5', '#b88442', '#657fa3', '#347154', '#ae5546'],
    tooltip: { trigger: 'item' },
    series: [{
      type: 'pie', radius: ['42%', '70%'],
      data: (Object.keys(statusLabel) as (keyof typeof statusLabel)[]).map(status =>
        ({ name: statusLabel[status], value: counts[status] })),
    }],
  }
}
