import { Skeleton, SkeletonGroup } from "../Skeleton";

export default function Example() {
  return (
    <SkeletonGroup label="Загрузка"><Skeleton variant="circle" width={72} height={24} /></SkeletonGroup>
  );
}
