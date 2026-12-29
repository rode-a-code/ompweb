import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { parseCategoryChange } from "@/lib/session-categories";
import { changeSessionCategoryList, loadSessionCategories, SessionCategoriesFullError, UnknownSessionCategoryError } from "@/lib/session-category-registry";

const HEADERS = { "Cache-Control": "no-store" } as const;

/** GET → `{ categories, sessions }`: the category list and every session's category. */
export async function GET() {
  return Response.json(loadSessionCategories(), { headers: HEADERS });
}

/** PATCH one edit of the list (add, update, move or delete a category; see
 *  CategoryChange). Answers what was saved. */
export async function PATCH(req: Request) {
  try {
    const change = parseCategoryChange(await parseJsonWithinLimit<unknown>(req, 4 * 1024));
    if (!change) return Response.json({ error: "Not a valid category change", code: "invalid_session_category_change" }, { status: 400 });
    return Response.json(changeSessionCategoryList(change), { headers: HEADERS });
  } catch (error) {
    if (error instanceof UnknownSessionCategoryError || error instanceof SessionCategoriesFullError) {
      return Response.json({ error: error.message, code: error.code }, { status: 409 });
    }
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json({ error: "Request body is too large", code: "request_too_large" }, { status: 413 });
    }
    if (error instanceof SyntaxError) {
      return Response.json({ error: "Invalid JSON request body", code: "invalid_json" }, { status: 400 });
    }
    console.error("[api/session-categories]", error);
    return Response.json({ error: "Could not save the categories", code: "session_categories_failed" }, { status: 500 });
  }
}
