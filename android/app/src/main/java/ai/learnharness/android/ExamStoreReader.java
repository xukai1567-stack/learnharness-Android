package ai.learnharness.android;

import android.content.Context;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.format.DateTimeParseException;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class ExamStoreReader {
    public static final String KIND_ADVANCE = "advance";
    public static final String KIND_BEFORE_START = "before_start";
    public static final String KIND_DAY_OF = "day_of";

    private static final int DEFAULT_REMINDER_DAYS = 3;
    private static final Pattern TIME_PATTERN =
        Pattern.compile("^([01]\\d|2[0-3]):([0-5]\\d)(?:-([01]\\d|2[0-3]):([0-5]\\d))?$");

    private ExamStoreReader() {}

    public static final class ExamItem {
        public final String id;
        public final String title;
        public final String date;
        public final String time;
        public final String courseId;
        public final String courseName;
        public final String location;
        public final String notes;
        public final int reminderDays;

        public ExamItem(
            String id,
            String title,
            String date,
            String time,
            String courseId,
            String courseName,
            String location,
            String notes,
            int reminderDays
        ) {
            this.id = id;
            this.title = title;
            this.date = date;
            this.time = time == null ? "" : time;
            this.courseId = courseId;
            this.courseName = courseName;
            this.location = location == null ? "" : location;
            this.notes = notes == null ? "" : notes;
            this.reminderDays = reminderDays;
        }
    }

    public static final class NextUpcomingExam {
        public final ExamItem exam;
        public final long daysLeft;
        public final boolean inProgress;

        public NextUpcomingExam(ExamItem exam, long daysLeft, boolean inProgress) {
            this.exam = exam;
            this.daysLeft = daysLeft;
            this.inProgress = inProgress;
        }
    }

    public static final class ReminderTrigger {
        public final ExamItem exam;
        public final String kind;
        public final LocalDateTime triggerTime;

        public ReminderTrigger(ExamItem exam, String kind, LocalDateTime triggerTime) {
            this.exam = exam;
            this.kind = kind;
            this.triggerTime = triggerTime;
        }
    }

    public enum ReadStatus {
        OK,
        NOT_FOUND,
        IO_ERROR,
        MALFORMED
    }

    public static final class ReadResult {
        public final ReadStatus status;
        public final List<ExamItem> exams;
        public final String error;

        public ReadResult(ReadStatus status, List<ExamItem> exams, String error) {
            this.status = status;
            this.exams = exams == null ? Collections.emptyList() : Collections.unmodifiableList(exams);
            this.error = error;
        }
    }

    public static File getExamsFile(Context context) {
        File profile = new File(context.getFilesDir(), "profile");
        File dataDir = new File(profile, "data");
        return new File(dataDir, "exams.json");
    }

    public static ReadResult readExamsDetailed(Context context) {
        if (context == null) {
            return new ReadResult(ReadStatus.IO_ERROR, Collections.emptyList(), "Context is null");
        }
        return readExamsFromFileDetailed(getExamsFile(context));
    }

    public static ReadResult readExamsFromFileDetailed(File file) {
        if (file == null || !file.exists()) {
            return new ReadResult(ReadStatus.NOT_FOUND, Collections.emptyList(), null);
        }
        if (!file.isFile()) {
            return new ReadResult(ReadStatus.IO_ERROR, Collections.emptyList(), "Exams path is not a regular file");
        }
        try {
            String raw = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
            return parseExamsJsonDetailed(raw);
        } catch (IOException e) {
            return new ReadResult(ReadStatus.IO_ERROR, Collections.emptyList(), e.getMessage());
        }
    }

    @SuppressWarnings("unchecked")
    public static ReadResult parseExamsJsonDetailed(String json) {
        if (json == null || json.trim().isEmpty()) {
            return new ReadResult(ReadStatus.MALFORMED, Collections.emptyList(), "Empty exams JSON");
        }
        try {
            Object parsed = new SimpleJsonParser(json).parse();
            if (!(parsed instanceof Map)) {
                return new ReadResult(ReadStatus.MALFORMED, Collections.emptyList(), "Root JSON value is not an object");
            }
            Map<String, Object> root = (Map<String, Object>) parsed;
            Object examsObj = root.get("exams");
            if (!(examsObj instanceof List)) {
                return new ReadResult(ReadStatus.MALFORMED, Collections.emptyList(), "Missing or non-array exams field");
            }
            List<Object> list = (List<Object>) examsObj;
            List<ExamItem> out = new ArrayList<>();
            for (Object itemObj : list) {
                if (!(itemObj instanceof Map)) continue;
                Map<String, Object> rec = (Map<String, Object>) itemObj;
                String id = optString(rec, "id").trim();
                String title = optString(rec, "title").trim();
                String date = optString(rec, "date").trim();
                if (id.isEmpty() || title.isEmpty() || parseLocalDate(date) == null) continue;
                String time = optString(rec, "time").trim();
                if (!time.isEmpty() && !TIME_PATTERN.matcher(time).matches()) {
                    time = "";
                }
                String courseId = optNullableString(rec, "courseId");
                String courseName = optNullableString(rec, "courseName");
                String location = optString(rec, "location").trim();
                String notes = optString(rec, "notes").trim();
                int reminderDays = optInt(rec, "reminderDays", DEFAULT_REMINDER_DAYS);
                out.add(new ExamItem(id, title, date, time, courseId, courseName, location, notes, reminderDays));
            }
            return new ReadResult(ReadStatus.OK, out, null);
        } catch (IllegalArgumentException e) {
            return new ReadResult(ReadStatus.MALFORMED, Collections.emptyList(), e.getMessage());
        }
    }

    public static List<ExamItem> readExams(Context context) {
        ReadResult result = readExamsDetailed(context);
        return result.status == ReadStatus.OK ? result.exams : Collections.emptyList();
    }

    public static List<ExamItem> readExamsFromFile(File file) {
        ReadResult result = readExamsFromFileDetailed(file);
        return result.status == ReadStatus.OK ? result.exams : Collections.emptyList();
    }

    public static List<ExamItem> parseExamsJson(String json) {
        ReadResult result = parseExamsJsonDetailed(json);
        return result.status == ReadStatus.OK ? result.exams : Collections.emptyList();
    }

    public static LocalDate parseLocalDate(String date) {
        if (date == null || date.length() != 10) return null;
        try {
            return LocalDate.parse(date);
        } catch (DateTimeParseException ignored) {
            return null;
        }
    }

    /**
     * Parses "HH:MM" -> [start, null] or "HH:MM-HH:MM" -> [start, end].
     * Returns [null, null] for empty or invalid input.
     */
    public static LocalTime[] parseTimeRange(String time) {
        if (time == null || time.trim().isEmpty()) return new LocalTime[]{null, null};
        Matcher m = TIME_PATTERN.matcher(time.trim());
        if (!m.matches()) return new LocalTime[]{null, null};
        LocalTime start = LocalTime.of(Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2)));
        LocalTime end = null;
        if (m.group(3) != null && m.group(4) != null) {
            end = LocalTime.of(Integer.parseInt(m.group(3)), Integer.parseInt(m.group(4)));
        }
        return new LocalTime[]{start, end};
    }

    public static List<ExamItem> sortChronologically(List<ExamItem> exams) {
        if (exams == null || exams.isEmpty()) return Collections.emptyList();
        List<ExamItem> sorted = new ArrayList<>(exams);
        sorted.sort(Comparator
            .comparing((ExamItem e) -> e.date == null ? "" : e.date)
            .thenComparing(e -> (e.time == null || e.time.isEmpty()) ? "99:99" : e.time)
            .thenComparing(e -> e.title == null ? "" : e.title));
        return sorted;
    }

    /**
     * Returns true if the exam has already ended at {@code now} under the half-open [start, end)
     * boundary. Date-only and start-only exams remain active until the end of their local calendar day.
     */
    public static boolean isExamEnded(ExamItem exam, LocalDateTime now) {
        if (exam == null || now == null) return true;
        LocalDate examDate = parseLocalDate(exam.date);
        if (examDate == null) return true;
        long daysLeft = ChronoUnit.DAYS.between(now.toLocalDate(), examDate);
        if (daysLeft < 0) return true;
        if (daysLeft > 0) return false;
        LocalTime[] range = parseTimeRange(exam.time);
        LocalTime start = range[0];
        LocalTime end = range[1];
        if (start != null && end != null) {
            return !now.toLocalTime().isBefore(end);
        }
        return false;
    }

    public static List<NextUpcomingExam> listUpcomingExams(
        List<ExamItem> exams,
        LocalDateTime now,
        int limit
    ) {
        if (exams == null || exams.isEmpty() || now == null || limit <= 0) {
            return Collections.emptyList();
        }
        LocalDate today = now.toLocalDate();
        LocalTime nowTime = now.toLocalTime();
        List<NextUpcomingExam> out = new ArrayList<>(Math.min(limit, exams.size()));

        for (ExamItem exam : sortChronologically(exams)) {
            LocalDate examDate = parseLocalDate(exam.date);
            if (examDate == null) continue;
            long daysLeft = ChronoUnit.DAYS.between(today, examDate);
            if (daysLeft < 0) continue;

            boolean inProgress = false;
            if (daysLeft == 0) {
                LocalTime[] range = parseTimeRange(exam.time);
                LocalTime start = range[0];
                LocalTime end = range[1];
                if (start != null && end != null) {
                    if (!nowTime.isBefore(end)) continue;
                    if (!nowTime.isBefore(start) && nowTime.isBefore(end)) {
                        inProgress = true;
                    }
                }
            }
            out.add(new NextUpcomingExam(exam, daysLeft, inProgress));
            if (out.size() >= limit) {
                break;
            }
        }
        return out;
    }

    public static NextUpcomingExam findNextUpcomingExam(List<ExamItem> exams, LocalDateTime now) {
        List<NextUpcomingExam> upcoming = listUpcomingExams(exams, now, 1);
        return upcoming.isEmpty() ? null : upcoming.get(0);
    }

    public static List<ReminderTrigger> computeReminderTriggers(ExamItem exam, LocalDateTime now) {
        if (exam == null || now == null || exam.reminderDays < 0) return Collections.emptyList();
        LocalDate examDate = parseLocalDate(exam.date);
        if (examDate == null) return Collections.emptyList();

        List<ReminderTrigger> triggers = new ArrayList<>(2);
        if (exam.reminderDays > 0) {
            LocalDateTime advance = examDate.minusDays(exam.reminderDays).atTime(8, 30);
            if (advance.isAfter(now)) {
                triggers.add(new ReminderTrigger(exam, KIND_ADVANCE, advance));
            }
        }

        LocalTime[] range = parseTimeRange(exam.time);
        LocalTime start = range[0];
        if (start != null) {
            LocalDateTime beforeStart = examDate.atTime(start).minusHours(1);
            if (beforeStart.isAfter(now)) {
                triggers.add(new ReminderTrigger(exam, KIND_BEFORE_START, beforeStart));
            }
        } else {
            LocalDateTime morningOf = examDate.atTime(8, 0);
            if (morningOf.isAfter(now)) {
                triggers.add(new ReminderTrigger(exam, KIND_DAY_OF, morningOf));
            }
        }

        triggers.sort(Comparator.comparing(t -> t.triggerTime));
        return triggers;
    }

    /**
     * Computes the next local time when the widget state may change:
     * either an exam starting/ending today, or the next local midnight (00:01).
     */
    public static LocalDateTime computeNextWidgetRefreshTime(List<ExamItem> exams, LocalDateTime now) {
        LocalDate today = now.toLocalDate();
        LocalDateTime earliest = today.plusDays(1).atTime(0, 1);
        if (exams == null || exams.isEmpty()) return earliest;

        for (ExamItem exam : exams) {
            LocalDate examDate = parseLocalDate(exam.date);
            if (examDate == null || !examDate.equals(today)) continue;
            LocalTime[] range = parseTimeRange(exam.time);
            if (range[0] != null) {
                LocalDateTime startDt = today.atTime(range[0]);
                if (startDt.isAfter(now) && startDt.isBefore(earliest)) {
                    earliest = startDt;
                }
            }
            if (range[1] != null) {
                LocalDateTime endDt = today.atTime(range[1]);
                if (endDt.isAfter(now) && endDt.isBefore(earliest)) {
                    earliest = endDt;
                }
            }
        }
        return earliest;
    }

    private static String optString(Map<String, Object> map, String key) {
        Object val = map.get(key);
        return val instanceof String ? (String) val : "";
    }

    private static String optNullableString(Map<String, Object> map, String key) {
        Object val = map.get(key);
        if (!(val instanceof String)) return null;
        String s = ((String) val).trim();
        return s.isEmpty() ? null : s;
    }

    private static int optInt(Map<String, Object> map, String key, int fallback) {
        Object val = map.get(key);
        if (val instanceof Number) {
            return ((Number) val).intValue();
        }
        return fallback;
    }

    /**
     * Minimal, pure-Java RFC 8259 JSON parser so unit tests run cleanly on JVM
     * without depending on Android's stubbed org.json classes.
     */
    private static final class SimpleJsonParser {
        private final String src;
        private int pos;

        SimpleJsonParser(String src) {
            this.src = src;
        }

        Object parse() {
            skipWhitespace();
            Object val = parseValue();
            skipWhitespace();
            if (pos != src.length()) throw new IllegalArgumentException("Trailing JSON content");
            return val;
        }

        private Object parseValue() {
            skipWhitespace();
            if (pos >= src.length()) throw new IllegalArgumentException("Unexpected end of JSON");
            char c = src.charAt(pos);
            if (c == '{') return parseObject();
            if (c == '[') return parseArray();
            if (c == '"') return parseString();
            if (c == 't') return parseLiteral("true", Boolean.TRUE);
            if (c == 'f') return parseLiteral("false", Boolean.FALSE);
            if (c == 'n') return parseLiteral("null", null);
            if (c == '-' || (c >= '0' && c <= '9')) return parseNumber();
            throw new IllegalArgumentException("Unexpected char: " + c);
        }

        private Map<String, Object> parseObject() {
            pos++; // '{'
            skipWhitespace();
            Map<String, Object> map = new LinkedHashMap<>();
            if (pos < src.length() && src.charAt(pos) == '}') {
                pos++;
                return map;
            }
            while (true) {
                skipWhitespace();
                if (pos >= src.length() || src.charAt(pos) != '"') {
                    throw new IllegalArgumentException("Expected object key");
                }
                String key = parseString();
                skipWhitespace();
                if (pos >= src.length() || src.charAt(pos) != ':') {
                    throw new IllegalArgumentException("Expected ':'");
                }
                pos++;
                Object val = parseValue();
                map.put(key, val);
                skipWhitespace();
                if (pos >= src.length()) throw new IllegalArgumentException("Unterminated object");
                char sep = src.charAt(pos++);
                if (sep == '}') return map;
                if (sep != ',') throw new IllegalArgumentException("Expected ',' or '}'");
            }
        }

        private List<Object> parseArray() {
            pos++; // '['
            skipWhitespace();
            List<Object> list = new ArrayList<>();
            if (pos < src.length() && src.charAt(pos) == ']') {
                pos++;
                return list;
            }
            while (true) {
                list.add(parseValue());
                skipWhitespace();
                if (pos >= src.length()) throw new IllegalArgumentException("Unterminated array");
                char sep = src.charAt(pos++);
                if (sep == ']') return list;
                if (sep != ',') throw new IllegalArgumentException("Expected ',' or ']'");
            }
        }

        private String parseString() {
            pos++; // '"'
            StringBuilder sb = new StringBuilder();
            while (pos < src.length()) {
                char c = src.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    if (pos >= src.length()) throw new IllegalArgumentException("Unterminated escape");
                    char esc = src.charAt(pos++);
                    switch (esc) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (pos + 4 > src.length()) throw new IllegalArgumentException("Invalid unicode escape");
                            String hex = src.substring(pos, pos + 4);
                            sb.append((char) Integer.parseInt(hex, 16));
                            pos += 4;
                            break;
                        default:
                            throw new IllegalArgumentException("Invalid escape: \\" + esc);
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated string");
        }

        private Object parseLiteral(String literal, Object value) {
            if (!src.startsWith(literal, pos)) {
                throw new IllegalArgumentException("Expected " + literal);
            }
            pos += literal.length();
            return value;
        }

        private Number parseNumber() {
            int start = pos;
            if (src.charAt(pos) == '-') pos++;
            boolean hasDigits = false;
            while (pos < src.length() && src.charAt(pos) >= '0' && src.charAt(pos) <= '9') {
                pos++;
                hasDigits = true;
            }
            if (!hasDigits) throw new IllegalArgumentException("Invalid number");
            boolean isFloat = false;
            if (pos < src.length() && src.charAt(pos) == '.') {
                isFloat = true;
                pos++;
                while (pos < src.length() && src.charAt(pos) >= '0' && src.charAt(pos) <= '9') pos++;
            }
            if (pos < src.length() && (src.charAt(pos) == 'e' || src.charAt(pos) == 'E')) {
                isFloat = true;
                pos++;
                if (pos < src.length() && (src.charAt(pos) == '+' || src.charAt(pos) == '-')) pos++;
                while (pos < src.length() && src.charAt(pos) >= '0' && src.charAt(pos) <= '9') pos++;
            }
            String numStr = src.substring(start, pos);
            try {
                if (isFloat) return Double.parseDouble(numStr);
                long lv = Long.parseLong(numStr);
                if (lv >= Integer.MIN_VALUE && lv <= Integer.MAX_VALUE) return (int) lv;
                return lv;
            } catch (NumberFormatException e) {
                throw new IllegalArgumentException("Invalid number: " + numStr);
            }
        }

        private void skipWhitespace() {
            while (pos < src.length()) {
                char c = src.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
                else break;
            }
        }
    }
}
