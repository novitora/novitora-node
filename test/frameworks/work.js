// What every program here does with an event. The check counts the lines that begin with "ran".
const failed = new Set();
export const handlers = {
  "job.succeeded": async (job) => {
    console.log(`ran ${job.id}`);
    if (job.reference === "slow") await new Promise((resolve) => setTimeout(resolve, 1000));
    if (job.reference === "fails once" && !failed.has(job.id)) {
      failed.add(job.id);
      throw new Error("the first time goes wrong");
    }
  },
};
