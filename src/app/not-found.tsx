import { HomeLink, MessagePanel } from '@/components/states/StatePanels';

export const metadata = {
  title: 'Page not found — ClassLeaf',
  robots: { index: false, follow: false },
};

export default function NotFound() {
  return (
    <MessagePanel
      eyebrow="404"
      title="This page doesn’t exist"
      body="The link may be mistyped or out of date. Check the address, or head back to ClassLeaf."
      actions={<HomeLink />}
    />
  );
}
