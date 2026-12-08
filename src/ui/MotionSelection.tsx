import { SegmentedControl, Tabs, type SegmentedControlProps, type TabsProps } from "@helpra/ui/primitives";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { SlidingRail } from "./SlidingRail.js";
import { TabPanelContent, TabPanelTransition } from "./TabPanelTransition.js";

type MotionTabsProps = TabsProps & {
  panel?: ReactNode;
  panelClassName?: string;
  panelPrefix?: ReactNode;
};

export function MotionTabs({ panel, panelClassName, panelPrefix, ...props }: MotionTabsProps) {
  const active = props.activeTabId;
  if (panel === undefined || active === undefined) {
    return <SlidingRail track=".helpra-tabs__list"><Tabs {...props} /></SlidingRail>;
  }
  // Tabs supplies stable tab/panel IDs when content is defined, including for empty inactive panels.
  const items = props.items.map(item => ({ ...item, content: item.id === active ? <>
    {panelPrefix}
    <TabPanelContent className={panelClassName}>{panel}</TabPanelContent>
  </> : null }));
  return <TabPanelTransition active={active}>
    <SlidingRail track=".helpra-tabs__list"><Tabs {...props} items={items} /></SlidingRail>
  </TabPanelTransition>;
}

export function MotionSegmentedControl<Value extends string>(props: SegmentedControlProps<Value>) {
  return <SlidingRail track=".helpra-segmented"><SegmentedControl {...props} /></SlidingRail>;
}

export function MotionTabPanel({ panel, animateHeight, ...props }: ComponentPropsWithoutRef<"div"> & { panel: string; animateHeight?: boolean }) {
  return <TabPanelTransition active={panel} animateHeight={animateHeight}><TabPanelContent {...props} /></TabPanelTransition>;
}
