import { useNavigate } from "react-router";
import type { GuideView } from "@aihot/contracts/education";
import type { Route } from "./+types/education-guide";
import { loadOr404 } from "../lib/api.server";
import { pageMeta } from "../lib/seo";
import { IconArrowLeft } from "../components/icons";
import { PhoneBar } from "../components/shell/PhoneBar";
import { navUp } from "../components/shell/nav";
import { historyIndex, type Screen } from "../components/shell/screens";
import { GuideReading } from "./education-reading";

export const handle: Screen = { home: navUp("/topics").tab, name: "教学专题" };
export const headers: Route.HeadersFunction = () => ({ "Cache-Control": "no-store", "X-Accel-Expires": "0" });

export async function loader({ params, request }: Route.LoaderArgs) {
  if (process.env.EDUCATION_ENABLED !== "true" || !/^[a-z0-9-]{1,60}$/.test(params.slug)) {
    throw new Response("Not found", { status: 404 });
  }
  return loadOr404<GuideView>("/api/site/education/" + params.slug, { signal: request.signal });
}

export function meta({ loaderData: guide }: Route.MetaArgs) {
  if (!guide) return [{ title: "专题未公开" }, { name: "robots", content: "noindex" }];
  return pageMeta({ title: guide.title, path: "/education/" + guide.slug, description: guide.intro, noindex: !guide.count });
}

export default function EducationGuide({ loaderData: guide }: Route.ComponentProps) {
  const navigate = useNavigate();
  return (
    <div className="mx-auto max-w-[760px] pb-10">
      <PhoneBar title={guide.title} back={{ to: "/education", label: "资料库" }} />
      <button type="button" onClick={() => historyIndex() ? navigate(-1) : navigate("/education")}
        className="mb-4 hidden items-center gap-1.5 py-2 text-[13px] text-ink-3 hover:text-accent lg:inline-flex">
        <IconArrowLeft size={15} /> 返回资料库
      </button>
      <div className="pt-3 lg:pt-0"><GuideReading guide={guide} /></div>
    </div>
  );
}
