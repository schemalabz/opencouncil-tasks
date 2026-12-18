/*
 * Generic task types
 */

/**
 * What a task's model calls cost, as a result carries it: four counters, always
 * numbers. `UsageStats` in lib/ai.ts does not fit — it wraps the SDK's own
 * `Usage`, whose cache counters are nullable and which carries fields no
 * consumer of a task result reads. A wire contract also should not be a
 * re-export of a vendored type that an SDK upgrade can change.
 */
export interface TaskTokenUsage {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
}

export interface TaskUpdate<T> {
    status: "processing" | "success" | "error" | "cancelled";
    stage: string;
    progressPercent: number;
    result?: T;
    error?: string;
    /** Structured source-resolution/download failure; absent for other errors and older servers. */
    mediaFailure?: MediaFailure;
    version: number | undefined;
}

export interface TaskRequest {
    callbackUrl: string;
}

/*
 * System endpoints
 */

export interface HealthResponse {
    status: 'healthy' | 'unhealthy';
    timestamp: string;
    environment: string;
    version: string;
    name: string;
    authenticated?: boolean;
    services?: {
        [serviceName: string]: any;
    };
}

export type MediaType = "audio" | "video";

/*
 * Content language of a city's meetings. Drives ASR language and the language
 * of all LLM-generated output. Independent of the UI locale a user views the
 * site in. Sent by the frontend on task requests alongside cityName.
 */
// A standard language identifier, resolved and validated by lib/language.ts.
export type CityLanguage = string;

/**
 * ISO 3166-1 alpha-2 country code of the city (e.g. 'GR', 'FR', 'RS'). Used to
 * restrict geocoding of subject locations to the right country. Deliberately
 * separate from CityLanguage — a language spans several countries ('fr' covers
 * France, Belgium and Switzerland; 'sr' covers Serbia, Bosnia and Montenegro),
 * so it cannot stand in for one. Optional on requests; defaults to Greece.
 *
 * @pattern ^[A-Z]{2}$
 */
export type CountryCode = string;

/**
 * The kind of the authority that holds a meeting: a municipality, or a Greek
 * region (Περιφέρεια). Sent by the frontend next to cityName. A request with
 * none is the request of a municipality. lib/authority.ts holds the wording
 * that each kind gets in the prompts.
 */
export type AuthorityType = 'municipality' | 'region';

/*
 * Task: Transcribe
 */

export interface TranscribeRequest extends TaskRequest {
    youtubeUrl: string;
    cityLanguage: CityLanguage;
    voiceprints?: Voiceprint[];
    /** Trade output quality for a sooner transcript: the video keeps its original loudness. */
    fast?: boolean;
    skipMux?: boolean;
}

export type TranscriptWithUtteranceDrifts = Transcript & {
    transcription: {
        utterances: (Utterance & { drift: number })[];
    };
};

// Processed speaker information in the final transcript
export interface SpeakerIdentificationResult extends DiarizationSpeakerMatch {
    speaker: number;  // Numeric speaker ID used in utterances
}

export type TranscriptWithSpeakerIdentification = TranscriptWithUtteranceDrifts & {
    transcription: {
        speakers: SpeakerIdentificationResult[];
    };
}

export interface TranscribeResult {
    videoUrl: string;
    audioUrl: string;
    muxPlaybackId: string | null;
    muxAssetId: string | null;
    transcript: TranscriptWithSpeakerIdentification;
    /** What the requested media URL turned out to be. */
    source: MediaSourceInfo;
}

/*
 * Media sources: any URL yt-dlp supports, a direct media file, or our own Spaces storage
 */

/** What the task server learned about a media URL. Fields the source does not report are absent. */
export interface MediaSourceInfo {
    /** How the server fetches it: from our own storage, as a plain file, or through yt-dlp. */
    kind: 'spaces' | 'file' | 'yt-dlp';
    /** The yt-dlp extractor that handles it (Youtube, Facebook, Vimeo, VimeoEvent, Generic, ...). */
    extractor?: string;
    /** The video's id at its source. */
    id?: string;
    title?: string;
    durationSeconds?: number;
    /** yt-dlp's live_status: not_live, is_live, is_upcoming, was_live or post_live. */
    liveStatus?: string;
    /** Source release/upload timestamp, ISO 8601; may be a file's Last-Modified time. Not proof of the meeting start. */
    startedAt?: string;
    uploader?: string;
    /** The page the video was found on, after following any embed. */
    webpageUrl?: string;
    thumbnailUrl?: string;
    chapters?: { title: string; startSeconds: number; endSeconds: number }[];
}

/** Why a media URL cannot be downloaded. */
export type MediaUnsupportedReason =
    /** No yt-dlp extractor and no known embedded player on the page. */
    | 'unsupported'
    /** A playlist, a channel, or a page with several videos, rather than one meeting's video. */
    | 'playlist'
    /** The video plays only on the site that embeds it: send that page's URL instead. */
    | 'embed_only'
    | 'login_required'
    /** The source serves the video encrypted. */
    | 'drm'
    /** Removed, private or otherwise gone at the source. */
    | 'unavailable'
    | 'not_found'
    /** Anything else; may succeed on a later try. */
    | 'error';

/** Machine-readable detail alongside the task callback's existing error text. */
export interface MediaFailure {
    reason: MediaUnsupportedReason;
    /** The condition might clear later; not permission for unbounded resubmission. */
    retryable: boolean;
    hint?: string;
}

export interface InspectMediaRequest {
    url: string;
}

/** Metadata extraction result, not a guarantee that every media fragment can be downloaded.
 * Spaces URLs are recognized without checking that the object exists. */
export type InspectMediaResponse =
    | { supported: true; source: MediaSourceInfo }
    | {
        supported: false;
        reason: MediaUnsupportedReason;
        /** Whether trying again later could succeed (only for `error`). */
        retryable: boolean;
        message: string;
        /** What to do instead, when there is something to do. */
        hint?: string;
    };

/*
 * Task: Diarize
 */

export interface DiarizeRequest extends TaskRequest {
    audioUrl: string;
    voiceprints?: Voiceprint[];
}

interface DiarizationSpeakerMatch {
    match: string | null;  // The identified personId if there's a match
    confidence: { [personId: string]: number; };
}

export interface DiarizationSpeaker extends DiarizationSpeakerMatch {
    speaker: string;  // The speaker ID from diarization (may include SEG prefix)
}

export type Diarization = {
    start: number;
    end: number;
    speaker: string;
}[];

export type DiarizeResult = {
    diarization: Diarization;
    speakers: DiarizationSpeaker[];
};

export type Voiceprint = {
    personId: string;
    voiceprint: string;
}

export interface TopicLabelInfo {
    name: string;
    description: string;
}

/*
 * Task: Process Agenda
 */

export interface ProcessAgendaRequest extends TaskRequest {
    agendaUrl: string;
    people: {
        id: string;
        name: string;
        role: string;
        party: string;
    }[];
    topicLabels: TopicLabelInfo[];
    cityName: string;
    /** The kind of the authority. A request with none is a municipality's. */
    authorityType?: AuthorityType;
    cityLanguage: CityLanguage;
    country?: CountryCode;
    date: string;
    /**
     * The body that holds the meeting, so its meeting can be told from another
     * one in the same agenda. A meeting with no body is the council's: type
     * only, no name.
     */
    administrativeBody?: { name?: string; type: AdministrativeBodyType };
    /** The meeting's start in the city's time (HH:MM): two meetings of one body on one day differ by the hour. */
    time?: string;
}

export type AdministrativeBodyType = 'council' | 'committee' | 'community';
/** The kind of meeting the invitation names (opencouncil's MeetingKind). Urgency is not a kind: `urgent` holds it. */
export type MeetingKind = 'ordinary' | 'special' | 'accountability' | 'activityReport' | 'budget' | 'presidencyElection' | 'financialAccounts';
/** How the sitting is held (opencouncil's MeetingFormat). */
export type MeetingFormat = 'inPerson' | 'remote' | 'hybrid' | 'byCirculation';

/**
 * A meeting as its invitation states it. Each value is null when the
 * invitation does not state it, and carries the phrase it was read from.
 */
export interface AgendaMeetingRecord {
    kind: MeetingKind | null;
    kindEvidence: string | null;
    /** Convened urgently («κατεπείγουσα», «έκτακτη»), for any kind; false when the invitation does not say so. */
    urgent: boolean;
    urgentEvidence: string | null;
    sessionNumber: number | null;
    sessionNumberEvidence: string | null;
    format: MeetingFormat | null;
    formatEvidence: string | null;
}

/** One of the meetings that an agenda calls: its record, and who holds it and when, as printed. */
export interface AgendaMeeting extends AgendaMeetingRecord {
    municipality: string | null;
    bodyName: string | null;
    /**
     * Whether the printed body is the request's body (sameBody, else its kind
     * of body); null when the body is not printed or the request names none.
     */
    ofThisBody: boolean | null;
    /** YYYY-MM-DD */
    date: string | null;
    /** HH:MM */
    time: string | null;
}

export interface SubjectContext {
    text: string;
    citationUrls: string[];
}

export interface SpeakerSegment {
    speakerSegmentId: string;
    summary: string | null;
}

export interface SpeakerContribution {
    speakerId: string | null;  // Compressed person ID, or null if speaker has no person record
    speakerName: string | null;  // Display name — always set, but especially important when speakerId is null
    text: string;  // Markdown with special reference links: [text](REF:UTTERANCE:id), [text](REF:PERSON:id), [text](REF:PARTY:id)
    order?: number | null;  // Display order within the subject (0-based)
}

export enum DiscussionStatus {
    ATTENDANCE = "ATTENDANCE",
    SUBJECT_DISCUSSION = "SUBJECT_DISCUSSION",
    PROCEDURAL_VOTE = "PROCEDURAL_VOTE",
    VOTE = "VOTE",
    OTHER = "OTHER"
}

export interface DiscussionRange {
    id: string;                       // UUID to track range continuity across batches
    startUtteranceId: string | null;  // null = starts before batch
    endUtteranceId: string | null;    // null = continues after batch
    status: DiscussionStatus;
    subjectId: string | null;         // required for SUBJECT_DISCUSSION/VOTE/PROCEDURAL_VOTE; null for ATTENDANCE/OTHER
}

export interface Location {
    type: "point" | "lineString" | "polygon";
    text: string; // e.g. an area, an address, a road name
    // A sequence of GeoJSON positions — just one for a point, more for a line or polygon.
    // Each position is [longitude, latitude], per RFC 7946; consumers pass these
    // to ST_GeomFromGeoJSON, which reads them in that order.
    coordinates: number[][];
}

export interface Subject {
    id: string;  // Unique identifier for the subject (used for mapping utteranceDiscussionStatuses)
    name: string;
    description: string;  // Markdown with special reference links: [text](REF:UTTERANCE:id), [text](REF:PERSON:id), [text](REF:PARTY:id)
    /**
     * The item as written on the official agenda (schemalabz/opencouncil#616).
     * processAgenda sets it for every subject. summarize never sets it.
     * When the field is absent, the app keeps the stored value.
     */
    agendaItemTitle?: string | null;
    /**
     * The agenda section the item sits under (issue 366). processAgenda sets it for
     * every subject; null means the agenda has one numbered list. summarize never
     * sends it, and an absent field leaves the stored value alone.
     */
    agendaSection?: { index: number; title: string } | null;
    agendaItemIndex: number | "BEFORE_AGENDA" | "OUT_OF_AGENDA";
    introducedByPersonId: string | null;

    speakerContributions: SpeakerContribution[];

    topicImportance: 'doNotNotify' | 'normal' | 'high';
    proximityImportance: 'none' | 'near' | 'wide';

    location: Location | null;

    topicLabel: string | null;
    context: SubjectContext | null;

    // Reference to primary subject if this was discussed jointly with other subjects
    // null for subjects discussed independently or primary subjects in a joint discussion
    // Set to the primary subject's ID for secondary subjects in a joint discussion
    discussedIn: string | null;

    // Set to true when subject won't be discussed: IN_AGENDA withdrawal/postponement, or OUT_OF_AGENDA rejected κατεπείγον.
    // Omit entirely for non-withdrawn subjects (absence means false).
    withdrawn?: boolean;
}

export interface ProcessAgendaResult {
    subjects: Subject[];
    warnings: TaskWarning[];
    /** The request's meeting; null when the invitation could not be read. The subjects stand on their own. */
    meetingRecord: AgendaMeetingRecord | null;
    /**
     * Every meeting the agenda calls, with how many of the subjects belong to
     * it. More than one means the subjects of other meetings are among
     * `subjects`: a record holds one meeting.
     */
    meetingsInAgenda: Array<AgendaMeeting & { subjectCount: number; isThisMeeting: boolean }>;
}

/*
 * Transcript
 * The shape follows Gladia's v2 response format, which downstream consumers
 * (opencouncil) depend on. Transcription now runs on ElevenLabs Scribe v3 —
 * src/lib/ScribeTranscribe.ts maps Scribe responses into this shape.
 */

export interface Transcript {
    metadata: {
        audio_duration: number;
        number_of_distinct_channels: number;
        billing_time: number;
        transcription_time: number;
    };
    transcription: {
        languages: string[];
        full_transcript: string;
        utterances: Utterance[];
    };
}

export interface Utterance {
    text: string;
    language: string;
    start: number;
    end: number;
    confidence: number; // arithmetic mean of word confidences
    minWordConfidence: number; // confidence of the least confident word
    totalConfidence: number; // product of word confidences ≈ P(every word is right); decays with utterance length
    channel: number;
    speaker: number;
    drift: number;
    words: Word[];
}

export interface Word {
    word: string;
    start: number;
    end: number;
    confidence: number;
}

/*
 * (Base) Request on Transcript
 */

// A generic type for requests that need a transcript as input
export interface RequestOnTranscript extends TaskRequest {
    transcript: {
        speakerName: string | null;
        speakerParty: string | null;
        speakerRole: string | null;
        speakerId: string | null;  // personId from voiceprint matching
        speakerSegmentId: string;
        // The diarization speaker this segment belongs to. Every segment of one
        // voice shares it, whether or not that voice has been matched to a person.
        speakerTagId?: string;
        text: string;
        utterances: {
            text: string;
            utteranceId: string;
            startTimestamp: number;
            endTimestamp: number;
        }[];
    }[];
    topicLabels: TopicLabelInfo[];
    cityName: string;
    /** The kind of the authority. A request with none is a municipality's. */
    authorityType?: AuthorityType;
    cityLanguage: CityLanguage;
    administrativeBodyName: string;  // e.g., "Δημοτικό Συμβούλιο"
    /**
     * The people who may speak at the meeting: the one list of people the
     * transcript tasks get. fixTranscript corrects names against it, and
     * identifies speakers from it when segments carry speakerTagId.
     */
    people?: RosterPerson[];
    /**
     * @deprecated The meeting's people grouped by party, from a caller that
     * predates `people`. Read only when `people` is absent. Remove it once
     * every caller sends `people`.
     */
    partiesWithPeople?: {
        name: string;
        people: {
            name: string;
            role: string;
        }[];
    }[];
    date: string;
}

/*
 * Fix Transcript
 */

/** One of a meeting's people: someone who may speak at it, and so someone a speaker can be identified as. */
export interface RosterPerson {
    id: string;
    name: string;
    /** Roles held on the meeting date, the ones in the meeting's body first. */
    role: string | null;
    /** The party's name on the meeting date. */
    party: string | null;
    /** Leads that party: "the head of the party" is a common way to give the floor. */
    partyHead?: boolean;
    /** Holds an active role in the administrative body that is meeting. */
    memberOfMeetingBody?: boolean;
}

/**
 * The kind of cue a transcript identification rests on, strongest first.
 * - named:          the speaker is given the floor by name, right before they speak
 * - rollCall:       a name is read out and the speaker answers
 * - selfIntroduced: the speaker states their own name or role
 * - addressed:      others address the speaker by name or role title
 * - roleBehaviour:  only what the speaker does (chairs, answers as the
 *                   executive); no name or title is spoken
 */
export type SpeakerEvidenceKind = "named" | "rollCall" | "selfIntroduced" | "addressed" | "roleBehaviour";

/**
 * Who a diarization speaker is, judged from the transcript text alone (the
 * chair giving the floor by name, roll calls, self-introductions). Independent
 * of voiceprint matching: the caller reconciles the two.
 */
export interface SpeakerHint {
    speakerTagId: string;
    personId: string;
    /**
     * Whether the task would act on this identification by itself. The task
     * decides, next to the prompt that produces the evidence, as it decides
     * whether a voiceprint matched: the caller compares identities and never
     * thresholds a number. A hint that is not actionable is a suggestion for a
     * reviewer and nothing more.
     */
    actionable: boolean;
    /** The strongest kind of evidence behind the identification; null when the model named none. */
    evidenceKind: SpeakerEvidenceKind | null;
    /** 0–100, the model's own number. For a reviewer to read, not a contract. */
    confidence: number;
    /** The decisive transcript line(s) with their timestamp, for a reviewer to check the name. */
    evidence: string;
}

/**
 * Who a diarization speaker is when they are not on the roster — a resident,
 * an employee, a representative — judged from the transcript text alone.
 * There is no person record to point at, so the hint carries a label for the
 * speaker tag, in the form reviewers write there.
 */
export interface UnlistedSpeakerHint extends Omit<SpeakerHint, "personId"> {
    /** "Επώνυμο Όνομα - Ιδιότητα": the capacity only when it was spoken, and alone when no name was. */
    name: string;
}

export interface FixTranscriptRequest extends RequestOnTranscript {
    // Agenda/subject titles of the meeting — a source for street, project, and
    // entity names that the meeting's people don't cover
    agendaItems?: { name: string }[];
}

export interface FixTranscriptResult {
    updateUtterances: {
        utteranceId: string;
        markUncertain: boolean;
        text: string;
    }[];
    /** One entry per speaker the transcript identifies as a roster person. Absent when the request had no `people` or no speaker tag ids. */
    speakerHints?: SpeakerHint[];
    /** One entry per speaker the transcript names who is not on the roster. Absent when speakerHints is. */
    unlistedSpeakerHints?: UnlistedSpeakerHint[];
}

/*
 * Fix From Minutes (schemalabz/opencouncil#876)
 *
 * Corrects a transcript from the municipality's own verbatim minutes and
 * names the speakers from the labels of those minutes. The shapes below are
 * the contract with opencouncil's result handler: change them together.
 */

export interface FixFromMinutesRequest extends RequestOnTranscript {
    /** The municipality's minutes document, a PDF or a DOCX. */
    municipalMinutesUrl: string;
    /** YYYY-MM-DD in the city's time zone, to pick the meeting inside a document that holds several. */
    meetingDate: string;
    /** As the municipality prints it. Null when the record has none: the date alone picks the section. */
    sessionNumber: number | null;
}

/** Where a correction's wording came from: the turn of the minutes that aligned with the utterance. */
export interface MinutesSource {
    /** 1-based page of the document the turn starts on; 1 for a document without pages (DOCX). */
    page: number;
    /** The speaker label of the turn as the minutes print it. */
    label: string;
    /** 0-based index of the turn in the section, after the model check. */
    turnIndex: number;
}

export interface FixFromMinutesReport {
    document: {
        /** The section of the document that was read; null when the document holds one meeting only. */
        section: { page: number; pages: number } | null;
        /** Share (0–1) of the section's text that falls inside a speaker turn, after the model check. */
        coverage: number;
        /** Turn starts the model check added to the parser's. */
        checkAdded: number;
        /** Parser labels the model check removed as not a speaker. */
        checkRemoved: number;
        /** Model answers the code could not locate in the text, and so ignored. */
        checkDropped: number;
        /** Model calls that failed. The parser's turns stand in their range. */
        checkFailedChunks: number;
    };
    alignment: {
        turns: number;
        /** Turns with at least one aligned utterance. */
        alignedTurns: number;
        /** Aligned turns whose match rate is under the verbatim gate; they correct nothing. */
        turnsUnderGate: number;
        /** Utterances with no aligned word in the minutes. */
        utterancesUnmatched: number;
    };
    corrections: {
        utterancesChanged: number;
        /** Difference regions where the minutes' words replaced ours. The two sides can differ in their number of words. */
        substitutions: number;
        /** Words only the minutes have, added to an utterance. */
        insertions: number;
        /** Words only our transcript has, removed from an utterance. */
        deletions: number;
        /** Words of the minutes in the regions that were left alone. */
        insertionsSkipped: number;
        /** Words of our transcript in the regions that were left alone. */
        deletionsSkipped: number;
    };
    speakers: {
        /** Speaker tags with an actionable `minutes` opinion. */
        actionable: number;
        /** Tags the minutes give to more than one person, or to one person below the purity floor. */
        contested: { speakerTagId: string; people: { personId: string; share: number; from: number; to: number }[] }[];
        /** Tags where the minutes' actionable opinion contradicts the speaker the request carries. */
        disagreements: { speakerTagId: string; opinions: { method: 'voiceprint' | 'transcript' | 'minutes'; personId: string }[] }[];
        /** Speaker labels of the minutes that resolved to nobody on the roster. */
        unresolvedLabels: string[];
    };
}

export interface FixFromMinutesResult {
    updateUtterances: {
        utteranceId: string;
        text: string;
        markUncertain: false;
        source: MinutesSource;
    }[];
    /**
     * One per speaker tag the minutes name. Same shape as the transcript hints;
     * confidence is the purity. Absent when the request had no `people` or no
     * speaker tag ids: the pass did not run, and the app keeps what it has.
     */
    speakerHints?: SpeakerHint[];
    report: FixFromMinutesReport;
}

/*
 * Summarize
 */

export interface SummarizeRequest extends RequestOnTranscript {
    /** Geocoding country for subject locations. Enrichment-only, hence not on
     *  RequestOnTranscript — fixTranscript never geocodes. */
    country?: CountryCode;
    requestedSubjects: string[];
    /** The app's stored subjects. `id` is the database id when the app sends one
     *  (issue 366); older apps send none, and the compressor hashes one instead. */
    existingSubjects: Array<Omit<Subject, 'id'> & { id?: string }>;
    additionalInstructions?: string;
}

export interface SummarizeResult {
    speakerSegmentSummaries: {
        speakerSegmentId: string;
        topicLabels: string[];
        summary: string | null;
        type: "PROCEDURAL" | "SUBSTANTIAL";
    }[];

    subjects: Subject[];

    utteranceDiscussionStatuses: {
        utteranceId: string;
        status: DiscussionStatus;
        subjectId: string | null;  // required for SUBJECT_DISCUSSION/VOTE/PROCEDURAL_VOTE; null for ATTENDANCE/OTHER
    }[];
}

/*
 * Split Media File
 */

export interface SplitMediaFileRequest extends TaskRequest {
    url: string; // an mp4 or mp3 url
    type: MediaType;
    parts: {
        // a part of the file, consisting of multiple contiguous segments
        id: string;
        segments: {
            // a contiguous segments of the media file
            startTimestamp: number;
            endTimestamp: number;
        }[];
    }[];
}

export interface SplitMediaFileResult {
    parts: {
        id: string;
        url: string;
        type: MediaType;
        duration: number;
        startTimestamp: number;
        endTimestamp: number;
        muxPlaybackId?: string;
        muxAssetId?: string;
    }[];
}

/*
 * Generate Highlight
 */
export interface GenerateHighlightRequest extends TaskRequest {
    media: {
        type: 'video';
        videoUrl: string;
    };
    parts: Array<{
        id: string; // highlightId
        utterances: Array<{
            utteranceId: string;
            startTimestamp: number;
            endTimestamp: number;
            text: string;
            speaker?: {
                id?: string;
                name?: string;
                partyColorHex?: string;
                partyLabel?: string;
                roleLabel?: string;
            };
        }>;
    }>;
    render: {
        includeCaptions?: boolean;
        includeSpeakerOverlay?: boolean;
        aspectRatio?: AspectRatio;

        /** Caption style preset id ('team' | 'sweep' | 'pop' | 'card', or one defined in captions.json). Omitted → server default. */
        captionStyle?: string;

        // Social media formatting options (only used when aspectRatio is 'social-9x16')
        socialOptions?: {
            marginType?: 'blur' | 'solid';
            backgroundColor?: string;
            zoomFactor?: number;
        };
    };
}
// Shared rendering types
export type AspectRatio = 'default' | 'social-9x16';

export interface GenerateHighlightResult {
    parts: Array<{
        id: string; // highlightId
        url: string;
        muxPlaybackId?: string;
        muxAssetId?: string;
        duration: number;
        startTimestamp: number;
        endTimestamp: number;
        /** Caption preset used, and a digest of its resolved values. */
        captionStyle?: string;
        captionPresetHash?: string;
    }>;
}

/**
 * Generate Voiceprint Task Types
 */

export interface GenerateVoiceprintRequest extends TaskRequest {
    mediaUrl: string; // URL to audio or video source
    segmentId: string; // Speaker segment ID used for the voiceprint
    startTimestamp: number; // Start timestamp in the media file
    endTimestamp: number; // End timestamp in the media file
    // Used only for file naming in S3
    cityId: string;
    personId: string;
}

export interface GenerateVoiceprintResult {
    audioUrl: string; // URL to the extracted audio
    voiceprint: string; // Voiceprint embedding vector in base64
    duration: number; // Duration of the audio
}

/*
 * Extract Decisions (PDF → structured data)
 */

/** Shared warning shape for all task results. */
export interface TaskWarning<TCode extends string = string> {
    code: TCode;
    severity: 'info' | 'warning' | 'error';
    message: string;
}

/** Per-decision warning. See DecisionWarningCode in decisionValidation.ts for the full list of codes. */
export type DecisionWarning = TaskWarning;

export type VoteValue = 'FOR' | 'AGAINST' | 'ABSTAIN' | 'PRESENT' | 'DID_NOT_VOTE';

/** The roll call as printed on one page, with the ids the names resolved to. */
export interface DocumentRollCall {
    layout: 'composition_and_absent' | 'present_and_absent';
    composition: string[];
    present: string[];
    absent: string[];
    presentIds: string[];
    absentIds: string[];
}

/** What one document states, matched to ids. Nothing here is computed across documents. */
export interface ExtractedDecisionResult {
    subjectId: string;
    excerpt: string;
    references: string;
    /**
     * The decision's own number (Αρ. Απόφασης / Πράξη), extracted from the document.
     * Never Diavgeia's protocol number — that field is municipality-defined and is
     * mirrored separately at match time.
     */
    decisionNumber?: string | null;
    subjectInfo: { number: number; isOutOfAgenda: boolean } | null;
    /** The extractor did not reach ΑΠΟΦΑΣΙΖΕΙ. */
    incomplete: boolean;
    /** Always present: every page states some form of roll call, and an empty one is reported as NO_ATTENDANCE rather than as a missing record. */
    rollCall: DocumentRollCall;
    mayorPresent: StatedPresence | null;
    /** Who presided when the page says someone did in the mayor's or president's place. */
    presidedBy: ResolvedStatedName | null;
    /** Who kept the minutes in the secretary's place, when the page says so; bodies whose ΤΑ ΜΕΛΗ leaves the secretary out leave the acting one out too. */
    actingSecretary: ResolvedStatedName | null;
    /** The item heading as printed; "" when the page prints none, and then subjectInfo is null. */
    subjectHeading: string;
    /** The page's own list of who was present for THIS decision (ΤΑ ΜΕΛΗ after the decision text; an ΑΠΟΧΩΡΗΣΑΝΤΕΣ column is departures, never this), with ids; null when the page prints none. Never the opening roll call. */
    decisionAttendance: ResolvedStatedPresentList | null;
    voteResult: string | null;
    /** Counts printed in the phrase, per vote value; null when not printed. */
    voteTally: Record<VoteValue, number | null>;
    /** Named votes only, as printed; never an inferred FOR. One row per person — a name printed twice keeps its first vote. */
    voteDetails: { personId: string; name: string; vote: VoteValue }[];
    /** The changes this document states, as it states them; a per-vote absence is one `absent_for_vote` entry, and opencouncil combines the entries across pages. */
    attendanceChanges: AttendanceEvent[];
    unmatchedMembers: string[];
    /** How each name this page states was matched: by token-sort, by the model, or not at all. */
    nameMatches: { name: string; personId: string | null; method: 'token' | 'llm' | null }[];
    fromCache?: boolean;
    warnings: DecisionWarning[];
    /** Metadata fetched from Diavgeia API for needsExtraction subjects */
    diavgeiaTitle?: string;
    diavgeiaPublishDate?: string; // ISO date
    /** Diavgeia's own protocolNumber field, mirrored verbatim. Municipality-defined semantics. */
    diavgeiaProtocolNumber?: string;
}

/*
 * What a document states, with the sentence it states it in
 *
 * A reading is only auditable beside the words it was read from, so every fact
 * the reader takes from a sentence carries that sentence. These three shapes
 * were repeated inline at thirteen sites, and two of them differed only in
 * whether the value was a name or a flag.
 */

/** A name the page prints, with the sentence it prints it in. `name` is "" when the page says nobody. */
export interface StatedName {
    name: string;
    rawText: string;
}

/** A name the page prints, resolved to a person; `personId` is null when the name matched nobody. */
export interface ResolvedStatedName extends StatedName {
    personId: string | null;
}

/** Something the page states as present or not, with the sentence it states it in. */
export interface StatedPresence {
    present: boolean;
    rawText: string;
}

/** A list of names the page prints as present, with the line that heads them. */
export interface StatedPresentList {
    present: string[];
    rawText: string;
}

/** A stated present list resolved to people; ids the roster did not match are left out. */
export interface ResolvedStatedPresentList extends StatedPresentList {
    presentIds: string[];
}

/*
 * Task: Poll Decisions (Diavgeia) — includes extraction
 */

export type AttendanceAnchorKind = 'agenda_item' | 'decision_number' | 'subject' | 'phase' | 'session_start' | 'session_end';
export type AttendancePhase = 'pre_agenda' | 'out_of_agenda';

/**
 * One arrival, departure or per-vote absence as a document states it. `subjectId`
 * is set for kind `subject` (the document's own). An `absent_for_vote` is out
 * for the decisions its anchor names: its own subject, or decisions
 * `decisionNumber`–`decisionNumberTo`.
 */
export interface AttendanceEvent {
    /** Resolved person, or null when the name matched nobody in the roster. */
    personId: string | null;
    name: string;
    type: 'arrival' | 'departure' | 'absent_for_vote';
    anchor: {
        kind: AttendanceAnchorKind;
        agendaItemIndex: number | null;
        nonAgendaReason: 'outOfAgenda' | null;
        decisionNumber: string | null;
        /** The last decision of a stated range («στις με αρ. 31 – 40» → "40"); null otherwise. */
        decisionNumberTo?: string | null;
        subjectId: string | null;
        phase: AttendancePhase | null;
        timing: 'before' | 'during' | 'after' | null;
    };
    rawText: string;
    /** How many of the session's documents stated it. */
    reportingPdfCount: number;
    totalPdfCount: number;
}

export interface PollDecisionsRequest extends TaskRequest {
    meetingDate: string; // ISO date of the meeting
    diavgeiaUid: string; // Organization UID on Diavgeia
    /**
     * Optional scopes to search, one Diavgeia query each, unioned by ADA.
     * Each entry is `unit[:signer]`: a bare `"81689"` filters by unit only,
     * and `"84655:100010590"` also filters by signer, which separates bodies
     * that share one unit (Athens publishes 7 communities under `84655`).
     */
    diavgeiaUnitIds?: string[];
    /** The kind of the authority. A request with none is a municipality's. */
    authorityType?: AuthorityType;
    /** Person ID of the head of the authority (the mayor, or the regional governor of a region), for presence extraction. */
    mayorId?: string;
    forceExtract?: boolean; // Skip extraction cache and reprocess all PDFs
    /**
     * Missing = extract, as before. `false` = find and link decisions only: the
     * poll makes no extraction call and returns `extractions: null`. The page-1
     * reading for matching still runs. The app sends `false` for a body with no
     * conventions record, so no body is extracted without its conventions.
     */
    extract?: boolean;
    people: { id: string; name: string }[];
    subjects: Array<{
        subjectId: string;
        name: string;
        agendaItemIndex: number | null;
        nonAgendaReason?: string | null;
        existingDecision?: {
            /** Absent for a decision that is not on Diavgeia (an uploaded or external PDF). */
            ada?: string;
            decisionTitle: string;
            pdfUrl: string;
            needsExtraction?: boolean;
        };
    }>;
    /** The polled meeting's administrative-body name, for the (body, date) partition. Absent = date-only partitioning. */
    administrativeBodyName?: string | null;
    /** The body's conventions rendered as sentences for the prompt; opencouncil owns the glossary. */
    conventionsText?: string | null;
    /** Fetch window derived by the app from publication-lag history. Absent = legacy 45-day window. */
    window?: { fromDate: string; toDate: string };
    /**
     * Reading-cache handshake: the city's stored candidates in the window, plus
     * the open candidates of this meeting. Presence + readStatus decide whether
     * to read again. A candidate marked `own` that the window does not return is
     * fetched by its ΑΔΑ, so the resolver sees it again.
     */
    knownDecisions?: Array<{ ada: string; meetingDate: string | null; readStatus: string; own?: boolean }>;
    /**
     * ΑΔΑ values a person typed for this meeting. Each is fetched on its own,
     * outside the organization, unit and date scope, and a published one joins
     * the documents this poll reads. The outcome of each is in `lookups`.
     */
    lookupAdas?: string[];
}

export interface PollDecisionsResult {
    /**
     * Every decision READ in this poll's window — not only this meeting's.
     * subjectId null = unplaced; rows declaring another meeting carry no
     * matching fields. The app upserts the whole list into DecisionCandidate.
     */
    decisions?: Array<{
        ada: string;
        title: string | null;
        pdfUrl: string;
        protocolNumber: string | null;   // Diavgeia's field, verbatim
        publishDate: string | null;
        meetingDate: string | null;
        decisionNumber: string | null;
        /** The deliberative body as the document states it. */
        body: string | null;
        readStatus: string;
        /** True when the reading was echoed from knownDecisions, not freshly read — reading fields carry no new information. */
        fromKnown: boolean;
        subjectId: string | null;
        confidence: number | null;
        reasoning: string | null;
    }>;
    /** One entry per `lookupAdas` value, in request order. Absent when the request had none. */
    lookups?: Array<{
        /** Diavgeia's ΑΔΑ when found or normalizable, else the value as sent. */
        ada: string;
        outcome: 'found' | 'not_found' | 'error';
        organizationId: string | null;
        /** Set only when the document belongs to another organization than `diavgeiaUid`. Holds the organization id when the name lookup fails. */
        organizationLabel: string | null;
    }>;
    matches: Array<{
        subjectId: string;
        ada: string; // Unique Diavgeia decision identifier
        decisionTitle: string; // Title of the decision in Diavgeia
        pdfUrl: string;
        protocolNumber: string;
        publishDate: string; // ISO date when decision was published on Diavgeia
        matchConfidence: number; // 0-1 confidence score
        reasoning?: string | null; // resolver's stated reasoning for this match
    }>;
    reassignments: Array<{
        ada: string;
        fromSubjectId: string;
        toSubjectId: string;
        reason: string;
    }>;
    unmatchedSubjects: Array<{
        subjectId: string;
        name: string;
        reason: string;
    }>;
    ambiguousSubjects: Array<{
        subjectId: string;
        name: string;
        candidates: Array<{
            ada: string;
            pdfUrl: string;
            title: string;
            similarity: number;
        }>;
    }>;
    extractions: {
        decisions: ExtractedDecisionResult[];
        warnings: string[];
    } | null;
    usage: TaskTokenUsage;
    metadata?: {
        diavgeiaUid: string;
        query: object;
        fetchedCount: number;
        matchedCount: number;
        unmatchedCount: number;
        ambiguousCount: number;
    };
}
