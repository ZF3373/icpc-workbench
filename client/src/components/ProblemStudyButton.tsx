import { Button, Tooltip } from 'antd';
import { AimOutlined } from '@ant-design/icons';
import { openProblemStudy, type StudyIdentity } from '../studyEvents';

export default function ProblemStudyButton({ platform, problemKey, label }: StudyIdentity & { label?: string }) {
  return <Tooltip title="题目学习记录、收藏与目标"><Button size="small" type="text" aria-label={`${problemKey} 题目笔记与目标`}
    icon={<AimOutlined />} onClick={event => { event.stopPropagation(); openProblemStudy({ platform, problemKey }); }}>
    {label}
  </Button></Tooltip>;
}
