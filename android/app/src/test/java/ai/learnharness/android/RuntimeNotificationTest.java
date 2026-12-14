package ai.learnharness.android;

import org.junit.Test;
import java.io.IOException;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import static org.junit.Assert.*;

public class RuntimeNotificationTest {

    @Test
    public void formatShortProgressTextClampsAndFormatsSingleOrBatch() {
        assertEquals("0%", RuntimeService.formatShortProgressText(-10, 1));
        assertEquals("0%", RuntimeService.formatShortProgressText(0, 1));
        assertEquals("42%", RuntimeService.formatShortProgressText(42, 1));
        assertEquals("100%", RuntimeService.formatShortProgressText(150, 1));
        assertEquals("42%", RuntimeService.formatShortProgressText(42, 0));
        assertEquals("2份 65%", RuntimeService.formatShortProgressText(65, 2));
        assertEquals("3份 100%", RuntimeService.formatShortProgressText(120, 3));
        assertEquals("2份 0%", RuntimeService.formatShortProgressText(-5, 2));
    }

    @Test
    public void buildCancelJobPathEncodesJobId() {
        assertEquals("/api/library/jobs/job-123", RuntimeService.buildCancelJobPath("job-123"));
        assertEquals("/api/library/jobs/job%2Fwith%20space", RuntimeService.buildCancelJobPath("job/with space"));
    }

    @Test
    public void extractActiveJobIdsFiltersOnlyActiveStates() {
        String json = "{"
            + "\"jobs\":["
            + "{\"id\":\"j1\",\"state\":\"queued_upload\",\"progress\":5,\"meta\":{\"page\":1}},"
            + "{\"id\":\"j2\",\"state\":\"uploading\",\"progress\":20,\"tags\":[\"a\",\"b\"]},"
            + "{\"id\":\"j3\",\"state\":\"queued_parse\",\"progress\":30},"
            + "{\"id\":\"j4\",\"state\":\"parsing\",\"progress\":55,\"message\":\"解析 \\\"高等数学\\\"\"},"
            + "{\"id\":\"j5\",\"state\":\"downloading\",\"progress\":80},"
            + "{\"id\":\"j6\",\"state\":\"indexing\",\"progress\":95},"
            + "{\"id\":\"j7\",\"state\":\"completed\",\"progress\":100},"
            + "{\"id\":\"j8\",\"state\":\"failed\",\"progress\":40,\"error\":null},"
            + "{\"id\":\"j9\",\"state\":\"cancelled\",\"progress\":15},"
            + "{\"id\":\"\",\"state\":\"parsing\",\"progress\":50}"
            + "]}";

        Set<String> active = RuntimeService.extractActiveJobIds(json);
        assertEquals(new HashSet<>(Arrays.asList("j1", "j2", "j3", "j4", "j5", "j6")), active);
    }

    @Test
    public void extractActiveJobIdsHandlesEmptyAndMalformedJson() {
        assertTrue(RuntimeService.extractActiveJobIds(null).isEmpty());
        assertTrue(RuntimeService.extractActiveJobIds("").isEmpty());
        assertTrue(RuntimeService.extractActiveJobIds("{}").isEmpty());
        assertTrue(RuntimeService.extractActiveJobIds("{\"jobs\":[]}").isEmpty());
        assertTrue(RuntimeService.extractActiveJobIds("not-json").isEmpty());
        assertTrue(RuntimeService.extractActiveJobIds("{\"jobs\":[{\"id\":\"j1\",\"state\":\"parsing\"").isEmpty());
    }

    @Test
    public void classifyFinishedJobsDoesNotNotifyOnCancelledBatch() {
        String jobsJson = "{\"jobs\":["
            + "{\"id\":\"j1\",\"state\":\"cancelled\"},"
            + "{\"id\":\"j2\",\"state\":\"cancelled\"}"
            + "]}";
        Set<String> tracked = new HashSet<>(Arrays.asList("j1", "j2"));
        assertEquals(RuntimeService.ParseBatchOutcome.NONE, RuntimeService.classifyFinishedJobsJson(tracked, jobsJson));
    }

    @Test
    public void classifyFinishedJobsHandlesCompletedPartialFailedAndEmpty() {
        String completedWithCancelled = "{\"jobs\":["
            + "{\"id\":\"j1\",\"state\":\"completed\"},"
            + "{\"id\":\"j2\",\"state\":\"cancelled\"}"
            + "]}";
        assertEquals(
            RuntimeService.ParseBatchOutcome.COMPLETED,
            RuntimeService.classifyFinishedJobsJson(new HashSet<>(Arrays.asList("j1", "j2")), completedWithCancelled)
        );

        String partial = "{\"jobs\":["
            + "{\"id\":\"j1\",\"state\":\"completed\"},"
            + "{\"id\":\"j2\",\"state\":\"failed\"}"
            + "]}";
        assertEquals(
            RuntimeService.ParseBatchOutcome.COMPLETED_PARTIAL,
            RuntimeService.classifyFinishedJobsJson(new HashSet<>(Arrays.asList("j1", "j2")), partial)
        );

        String failedOnly = "{\"jobs\":[{\"id\":\"j1\",\"state\":\"failed\"}]}";
        assertEquals(
            RuntimeService.ParseBatchOutcome.FAILED,
            RuntimeService.classifyFinishedJobsJson(Collections.singleton("j1"), failedOnly)
        );

        String untrackedCompleted = "{\"jobs\":[{\"id\":\"other\",\"state\":\"completed\"}]}";
        assertEquals(
            RuntimeService.ParseBatchOutcome.NONE,
            RuntimeService.classifyFinishedJobsJson(Collections.singleton("j1"), untrackedCompleted)
        );

        assertEquals(RuntimeService.ParseBatchOutcome.NONE, RuntimeService.classifyFinishedJobsJson(Collections.emptySet(), completedWithCancelled));
        assertEquals(RuntimeService.ParseBatchOutcome.NONE, RuntimeService.classifyFinishedJobs(Collections.singleton("j1"), null));
        assertEquals(RuntimeService.ParseBatchOutcome.NONE, RuntimeService.classifyFinishedJobs(null, null));
    }

    @Test
    public void isRuntimeIdleFailsSafeOnEndpointErrorOrNullResponse() {
        RuntimeService.JsonEndpoint failingEndpoint = path -> {
            throw new IOException("connection refused");
        };
        assertFalse(RuntimeService.isRuntimeIdle(failingEndpoint));

        RuntimeService.JsonEndpoint nullEndpoint = path -> null;
        assertFalse(RuntimeService.isRuntimeIdle(nullEndpoint));
    }

    @Test
    public void cancelActionConstantMatchesExpectedContract() {
        assertEquals("ai.learnharness.android.ACTION_CANCEL_LIBRARY_PARSE", RuntimeService.ACTION_CANCEL_LIBRARY_PARSE);
        assertEquals("ai.learnharness.android.EXTRA_CANCEL_JOB_IDS", RuntimeService.EXTRA_CANCEL_JOB_IDS);
        assertEquals("/library", RuntimeService.LIBRARY_MANAGE_PATH);
    }

    @Test
    public void resolveCancelTargetJobIdsNeverCancelsNewlyAddedJob() {
        Set<String> activeWithNewJob = new LinkedHashSet<>(Arrays.asList("job-A", "job-B", "job-C"));
        List<String> boundBatch = Arrays.asList("job-A", "job-B");
        assertEquals(
            Arrays.asList("job-A", "job-B"),
            RuntimeService.resolveCancelTargetJobIds(boundBatch, activeWithNewJob)
        );

        Set<String> singlePlusNew = new LinkedHashSet<>(Arrays.asList("job-A", "job-C"));
        assertEquals(
            Collections.singletonList("job-A"),
            RuntimeService.resolveCancelTargetJobIds(Collections.singletonList("job-A"), singlePlusNew)
        );
    }

    @Test
    public void resolveCancelTargetJobIdsIsIdempotentAndFailClosed() {
        Set<String> onlyNewActive = new LinkedHashSet<>(Collections.singletonList("job-C"));
        assertTrue(RuntimeService.resolveCancelTargetJobIds(Collections.singletonList("job-A"), onlyNewActive).isEmpty());
        assertTrue(RuntimeService.resolveCancelTargetJobIds(Collections.singletonList("job-A"), Collections.emptySet()).isEmpty());
        assertTrue(RuntimeService.resolveCancelTargetJobIds(null, onlyNewActive).isEmpty());
        assertTrue(RuntimeService.resolveCancelTargetJobIds(Collections.emptyList(), onlyNewActive).isEmpty());
        assertTrue(RuntimeService.resolveCancelTargetJobIds(Collections.singletonList("job-A"), null).isEmpty());

        Set<String> active = new LinkedHashSet<>(Arrays.asList("job-A", "job-B"));
        assertEquals(
            Collections.singletonList("job-A"),
            RuntimeService.resolveCancelTargetJobIds(Arrays.asList(" job-A ", "job-A", "", null), active)
        );
    }

    @Test
    public void resolveProgressActionBindsSingleCancelAndRoutesMultipleToLibrary() {
        RuntimeService.ProgressActionSpec single = RuntimeService.resolveProgressAction(Collections.singletonList("job-A"));
        assertEquals(RuntimeService.ProgressActionKind.CANCEL_SINGLE, single.kind);
        assertEquals("取消解析", single.label);
        assertEquals(Collections.singletonList("job-A"), single.boundJobIds);
        assertNull(single.targetPath);

        RuntimeService.ProgressActionSpec multi = RuntimeService.resolveProgressAction(Arrays.asList("job-A", "job-B"));
        assertEquals(RuntimeService.ProgressActionKind.MANAGE_MULTIPLE, multi.kind);
        assertEquals("管理任务 (2)", multi.label);
        assertTrue(multi.boundJobIds.isEmpty());
        assertEquals("/library", multi.targetPath);

        RuntimeService.ProgressActionSpec empty = RuntimeService.resolveProgressAction(Collections.emptyList());
        assertEquals(RuntimeService.ProgressActionKind.NONE, empty.kind);
        assertTrue(empty.boundJobIds.isEmpty());
        assertNull(empty.targetPath);
    }

    @Test
    public void shouldUsePromotedLiveUpdateRequiresApi36AndEligibility() {
        assertTrue(RuntimeService.shouldUsePromotedLiveUpdate(36, true));
        assertTrue(RuntimeService.shouldUsePromotedLiveUpdate(37, true));
        assertFalse(RuntimeService.shouldUsePromotedLiveUpdate(36, false));
        assertFalse(RuntimeService.shouldUsePromotedLiveUpdate(35, true));
        assertFalse(RuntimeService.shouldUsePromotedLiveUpdate(34, true));
        assertFalse(RuntimeService.shouldUsePromotedLiveUpdate(33, true));
        assertFalse(RuntimeService.shouldUsePromotedLiveUpdate(33, false));
    }

    @Test
    public void classifyFinishedJobsFailedWithCancelledReportsFailedNotCompleted() {
        String failedAndCancelled = "{\"jobs\":["
            + "{\"id\":\"j1\",\"state\":\"failed\"},"
            + "{\"id\":\"j2\",\"state\":\"cancelled\"}"
            + "]}";
        assertEquals(
            RuntimeService.ParseBatchOutcome.FAILED,
            RuntimeService.classifyFinishedJobsJson(new HashSet<>(Arrays.asList("j1", "j2")), failedAndCancelled)
        );
    }
}
