import { OptimisticRebaseDemo } from "./OptimisticRebaseDemo.tsx";
import { TopKChurnDemo } from "./TopKChurnDemo.tsx";

export const DEMO_NAMES = ["optimistic-rebase", "topk-churn"] as const;
export type DemoName = (typeof DEMO_NAMES)[number];

export function Demo({ name }: { name: DemoName }) {
  switch (name) {
    case "optimistic-rebase":
      return <OptimisticRebaseDemo />;
    case "topk-churn":
      return <TopKChurnDemo />;
  }
}
