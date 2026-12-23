setTimeout(() => {
    throw new Error("late failure");
}, 10);
await new Promise(resolve => setTimeout(resolve, 1000));
