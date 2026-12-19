import { DashboardSkeleton } from '@/components/states/StatePanels';

export default function Loading() {
  return <DashboardSkeleton label="Loading notes…" cards={2} />;
}
