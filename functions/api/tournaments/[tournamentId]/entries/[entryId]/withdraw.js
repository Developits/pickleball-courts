import { handleRegistration } from "../../../../utils/tournaments/registration.js";
export const onRequest = context => handleRegistration(context, "entryWithdraw");
