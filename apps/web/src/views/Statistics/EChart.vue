<script setup lang="ts">
import { onMounted, onScopeDispose, ref, watch } from 'vue'
import { init, use, type EChartsCoreOption, type EChartsType } from 'echarts/core'
import { BarChart, LineChart, PieChart } from 'echarts/charts'
import { GridComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'

use([BarChart, LineChart, PieChart, GridComponent, TooltipComponent, CanvasRenderer])

const props = defineProps<{ label: string; option: EChartsCoreOption }>()
const element = ref<HTMLElement>()
let chart: EChartsType | undefined
let observer: ResizeObserver | undefined

onMounted(() => {
  if (!element.value) return
  chart = init(element.value)
  chart.setOption(props.option)
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(() => chart?.resize())
    observer.observe(element.value)
  }
})
watch(() => props.option, option => chart?.setOption(option, { notMerge: true }))
onScopeDispose(() => { observer?.disconnect(); chart?.dispose() })
</script>

<template>
  <div ref="element" class="chart" role="img" :aria-label="label" />
</template>

<style scoped>
.chart { width: 100%; height: 17rem; min-width: 0; }
</style>
