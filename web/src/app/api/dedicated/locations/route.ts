import catalog from "@/generated/services.json";

export function GET() {
  return Response.json(catalog.dedicated);
}
