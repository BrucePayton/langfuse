import Head from "next/head";
import { OpsInspectConsole } from "@/src/features/ops-inspect/components/OpsInspectConsole";

export default function InspectPage() {
  return (
    <>
      <Head>
        <title>Langfuse Inspect</title>
      </Head>
      <OpsInspectConsole />
    </>
  );
}

InspectPage.skipAppLayout = true;
