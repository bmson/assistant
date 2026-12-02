import { handleFamilyOccasionReview } from '@/lib/family-occasions-server';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleFamilyOccasionReview(request);
}
