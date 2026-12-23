await new Promise(resolve =>
    queueMicrotask(() => {
        resolve();
        throw new Error("during load");
    }),
);
