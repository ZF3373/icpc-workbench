import { DatePicker, Select, Space, Typography } from 'antd'
import dayjs from 'dayjs'
import { STATISTICS_PERIODS, localDateKey, type StatisticsRange, type StatisticsPeriod } from '../statisticsRange'

export default function StatisticsRangePicker({ value, onChange }: {
  value: StatisticsRange; onChange: (value: StatisticsRange) => void
}) {
  return <Space wrap size="small" aria-label="统计时间范围">
    <Typography.Text type="secondary">统计范围</Typography.Text>
    <Select aria-label="统计时间范围" value={value.period} style={{ width: 130 }}
      options={[...STATISTICS_PERIODS]} onChange={(period: StatisticsPeriod) => {
        const today = localDateKey(new Date())
        onChange(period === 'custom' ? { period, from: value.from ?? today, to: value.to ?? today } : { period })
      }} />
    {value.period === 'custom' && <DatePicker.RangePicker allowClear={false}
      value={[dayjs(value.from), dayjs(value.to)]} disabledDate={date => date.isAfter(dayjs(), 'day')}
      onChange={dates => { if (dates?.[0] && dates[1]) onChange({ period: 'custom', from: dates[0].format('YYYY-MM-DD'), to: dates[1].format('YYYY-MM-DD') }) }} />}
  </Space>
}
