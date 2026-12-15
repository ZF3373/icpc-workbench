import { useCallback, useEffect, useRef, useState } from 'react'
import type { LearningRoadmap } from '../../shared/src/learning.ts'
import { withScope, type AccountScope } from './accountScope'
import { get } from './api'

export function useLearningRoadmap(scope: AccountScope) {
  const [roadmap, setRoadmap] = useState<LearningRoadmap | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const sequence = useRef(0)
  const { platform, account } = scope
  const load = useCallback(() => {
    const seq = ++sequence.current
    setLoading(true)
    setError(null)
    setRoadmap(null)
    get<LearningRoadmap>(withScope('/api/learning/roadmap', { platform, account }))
      .then(data => { if (seq === sequence.current) setRoadmap(data) })
      .catch((cause: Error) => { if (seq === sequence.current) setError(cause.message) })
      .finally(() => { if (seq === sequence.current) setLoading(false) })
  }, [platform, account])

  useEffect(() => {
    load()
    return () => { sequence.current += 1 }
  }, [load])

  return { roadmap, loading, error, reload: load }
}
