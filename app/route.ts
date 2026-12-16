import { envLines, page } from "../lib/status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Home page: shows whether the three settings reached the server, without showing their values.
export function GET(): Response {
  const lines = envLines();
  const allOk = lines.every((l) => l.ok);
  return page(allOk ? "השרת פועל וההגדרות הגיעו" : "השרת פועל, אבל חסרה הגדרה", [
    ...lines,
    {
      ok: null,
      text: allOk
        ? "עכשיו אפשר לפתוח את כתובת הקונקטור המלאה (עם /mcp/ והמחרוזת הסודית) כדי לבדוק גם את החיבור למודל."
        : "אחרי שמתקנים הגדרה ב-Vercel צריך לעשות Redeploy, כי שינוי הגדרות לא נכנס לבד לגרסה שכבר רצה.",
    },
  ]);
}
