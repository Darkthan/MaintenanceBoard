CREATE TABLE "VulnerabilitySnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "capturedAt" DATETIME NOT NULL,
    "payload" TEXT NOT NULL
);

CREATE TABLE "VulnerabilityFollowup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "status" TEXT NOT NULL,
    "until" DATETIME
);
