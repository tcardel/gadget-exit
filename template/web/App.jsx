import { Page, Layout, Card, Text, Spinner } from "@shopify/polaris";
import { Routes, Route } from "react-router-dom";
import { useApi } from "./hooks/useApi";
import { api } from "./api";

// Port your Gadget web/ routes here. Replace `useFindMany(api.x)` etc. with
// useApi(() => apiFn()) hitting the routes you add in src/index.ts.
function Home() {
  const [{ data: shop, fetching, error }] = useApi(api.getShop);
  if (fetching) return <Spinner />;
  return (
    <Page title="__APP_NAME__">
      <Layout><Layout.Section><Card>
        <Text as="p">{error ? `Error: ${error.message}` : `Connected to ${shop?.myshopifyDomain}`}</Text>
      </Card></Layout.Section></Layout>
    </Page>
  );
}

export default function App() {
  return (
    <Routes>
      <Route path="*" element={<Home />} />
    </Routes>
  );
}
