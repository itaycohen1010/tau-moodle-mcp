# tau-moodle-mcp

<div dir="rtl">

קונקטור MCP שמחבר את Claude למודל של אוניברסיטת תל אביב, **לקריאה בלבד**. הוא רואה את הקורסים, ההרצאות, התרגילים, המטלות, ההודעות והציונים, ולא יכול להגיש, לפרסם או לשנות שום דבר במודל.

## הכלים

| כלי | מה הוא עושה |
|---|---|
| `list_courses` | הקורסים שאתה רשום אליהם |
| `get_course_contents` | כל הנושאים, הפעילויות והקבצים בקורס |
| `read_file` | קורא קובץ מהמודל או מאתר שהקורס מקשר אליו: PDF, Word, PowerPoint, zip, מחברות Jupyter, קוד, טקסט ותמונות קטנות |
| `get_webwork_dates` | תאריכי פתיחה והגשה של תרגילי WebWork (ופעילויות LTI אחרות): פותח כל תרגיל כמו לחיצה עליו באפליקציית המודל, וקורא רק את הדף |
| `download_file` | מחזיר קישור הורדה פרטי לקובץ עצמו, שעובד שעה אחת (ואם מבקשים, גם את הקובץ עצמו, עד 5MB). הקישור לא מכיל את מפתח המודל |
| `list_assignments` | מטלות, מועדי הגשה, הוראות, קבצים מצורפים והסטטוס שלך |
| `upcoming_deadlines` | מה צריך להגיש או מה קורה בימים הקרובים, כולל אירועי לוח שנה כמו מבחנים |
| `read_forums` | הודעות ופורומים של קורס |
| `search_files` | חיפוש חומרים לפי שם בכל הקורסים |
| `get_grades` | הציונים בקורס |

## התקנה (פעם אחת)

### 1. הכתובת של המודל
פתח את המודל בדפדפן והסתכל בשורת הכתובת. העתק את כל מה שבא **לפני** `/my` או `/course`.
למשל, אם הכתובת היא `https://moodle.tau.ac.il/2026/my/`, הערך הוא `https://moodle.tau.ac.il/2026`.

### 2. המפתח של המודל
במודל: התמונה שלך ← **העדפות** ← **מפתחות אבטחה**. בשורה **Moodle mobile web service** לוחצים **איפוס**, ומעתיקים את המפתח שמופיע.
- אם אתה משתמש באפליקציית מודל בטלפון, תצטרך להתחבר אליה מחדש.
- את המפתח לא שולחים לאף אחד ולא שומרים בקוד. הוא נכנס רק ל-Vercel.

### 3. מחרוזת סודית
צור מחרוזת אקראית ארוכה, לפחות 24 תווים, **אותיות ומספרים בלבד** (למשל ממחולל סיסמאות). היא תהיה חלק מכתובת הקונקטור, ובלעדיה השרת מחזיר "Not found".

### 4. Vercel
1. ב-Vercel: **Add New ← Project**, ובוחרים את הריפו `tau-moodle-mcp`. אם הוא לא מופיע, נותנים ל-Vercel גישה אליו דרך **Adjust GitHub App Permissions**.
2. Vercel מזהה Next.js לבד. לפני **Deploy**, פותחים **Environment Variables** ומוסיפים שלושה משתנים:
   - `MOODLE_URL`: הכתובת משלב 1
   - `MOODLE_TOKEN`: המפתח משלב 2
   - `MCP_SECRET`: המחרוזת משלב 3
3. לוחצים **Deploy**, ובסוף מעתיקים את כתובת הפרויקט, למשל `https://tau-moodle-mcp.vercel.app`.

### 5. Claude
ב-Claude: **Settings ← Connectors ← Add custom connector**.
- שם: `Moodle TAU`
- כתובת: `https://<הכתובת-מ-Vercel>/mcp/<MCP_SECRET>`
- את שדות ה-OAuth משאירים ריקים.

אחר כך אפשר לבדוק בשיחה חדשה: "תראה לי את הקורסים שלי במודל".

## אם משהו לא עובד
קודם פותחים בדפדפן את כתובת הקונקטור המלאה, זו עם `/mcp/` והמחרוזת הסודית. הדף אומר מה בסדר ומה לא.
אפשר לפתוח גם את הכתובת הראשית של הפרויקט ב-Vercel, בלי `/mcp/`: היא בודקת רק שההגדרות הגיעו לשרת.

- **שיניתי הגדרה ב-Vercel**: צריך Redeploy, כי שינוי הגדרות לא נכנס לבד לגרסה שכבר רצה.
- **invalidtoken**: המפתח אופס או הועתק לא נכון. מעדכנים את `MOODLE_TOKEN` ב-Vercel ועושים Redeploy.
- **Not found**: הכתובת בקונקטור לא מכילה בדיוק את `MCP_SECRET`.
- **401 מ-Vercel**: ב-Vercel, תחת **Settings ← Deployment Protection**, צריך לוודא שכתובת ה-Production לא חסומה.
- **שנה אקדמית חדשה**: אם למודל יש כתובת חדשה לשנה הבאה, מעדכנים את `MOODLE_URL`, מוציאים מפתח מהאתר החדש ועושים Redeploy.

## ביטול גישה
- **איפוס** של המפתח במודל מנתק את הקונקטור מיד.
- החלפת `MCP_SECRET` ב-Vercel (ואז Redeploy) הופכת את הכתובת הישנה ללא שמישה.

</div>

## Development

```bash
npm install
npm test        # runs every tool against a fake Moodle, no real account needed
npm run build
```

The server is stateless Streamable HTTP (`app/mcp/[secret]/route.ts`). The Moodle token is only sent to the host in `MOODLE_URL`, and on that host `read_file` accepts only `pluginfile.php` links. Links to other sites are fetched without the token, with private network addresses refused. `download_file` links (`app/download/[name]/route.ts`) are signed with a key derived from `MCP_SECRET`, expire after an hour, and carry only the file's address; the server adds the token when it fetches the file.
