import { NextResponse } from "next/server";
import { checkRateLimit } from "../../_lib/ai-rate-limit";

import {
  AI_SESSION_COOKIE,
  getOrCreateAISession,
  updateGeminiInteractionId,
} from "../../_lib/ai-session";

import { GoogleGenAI } from "@google/genai";

import {
  checkCabinAvailability,
  getCabinByNumber,
  getCabins,
} from "../../_lib/data-service";

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    timeout: 15000,
    retryOptions: {
      attempts: 1,
    },
  },
});

// const PRIMARY_MODEL = "gemini-3.6-flash";
const PRIMARY_MODEL = "gemini-3.5-flash-lite";
const FALLBACK_MODEL = "gemini-3.8-flash";

const getCabinTool = {
  type: "function",
  name: "get_cabin",
  description:
    "Gets information about one of The Wild Oasis cabins. Use this when the guest asks about a specific cabin.",
  parameters: {
    type: "object",
    properties: {
      cabinNumber: {
        type: "integer",
        description: "The cabin number shown to guests, from 1 to 8.",
      },
    },
    required: ["cabinNumber"],
  },
};

const getCabinsTool = {
  type: "function",
  name: "get_cabins",
  description:
    "Gets information about all cabins at The Wild Oasis. Use this when the guest asks about available cabins, cabin options, prices, capacities, or wants to compare cabins.",
  parameters: {
    type: "object",
    properties: {},
  },
};

const checkAvailabilityTool = {
  type: "function",
  name: "evaluate_cabin_for_stay",

  description:
    "Evaluates a specific cabin for a guest's requested stay. Checks date availability, verifies whether the cabin can accommodate the requested number of guests when provided, and returns cabin capacity and nightly pricing. Use this when the guest wants to evaluate a cabin for specific dates but is not yet preparing a reservation. If the guest wants to book and has provided all required booking details, use prepare_reservation_ai directly instead.",
  parameters: {
    type: "object",
    properties: {
      cabinNumber: {
        type: "integer",
        description: "The cabin number shown to guests, from 1 to 8.",
      },
      startDate: {
        type: "string",
        description: "The requested check-in date in YYYY-MM-DD format.",
      },
      endDate: {
        type: "string",
        description: "The requested check-out date in YYYY-MM-DD format.",
      },
      numGuests: {
        type: "integer",
        description:
          "Number of guests requested by the user. Include this whenever the user specifies a guest count.",
      },
    },
    required: ["cabinNumber", "startDate", "endDate"],
  },
};

const prepareReservationAITool = {
  type: "function",
  name: "prepare_reservation_ai",
  description:
    "Prepares a proposed reservation for guest confirmation. Use this when the guest wants to book a specific cabin and has provided the cabin number, check-in date, check-out date, and number of guests. This tool does not create a booking.",
  parameters: {
    type: "object",
    properties: {
      cabinNumber: {
        type: "integer",
        description: "Guest-facing cabin number, from 1 to 8.",
      },
      startDate: {
        type: "string",
        description: "Check-in date in YYYY-MM-DD format.",
      },
      endDate: {
        type: "string",
        description: "Check-out date in YYYY-MM-DD format.",
      },
      numGuests: {
        type: "integer",
        description: "Number of guests.",
      },
      observations: {
        type: "string",
        description: "Optional special requests from the guest.",
      },
    },
    required: ["cabinNumber", "startDate", "endDate", "numGuests"],
  },
};

const tools = [
  getCabinTool,
  getCabinsTool,
  checkAvailabilityTool,
  prepareReservationAITool,
];

async function getCabinForAI({ cabinNumber }) {
  if (cabinNumber < 1 || cabinNumber > 8) {
    throw new Error("Invalid cabin number");
  }

  return await getCabinByNumber(cabinNumber);
}

async function getCabinsForAI() {
  return await getCabins();
}

async function getCabinAvailabilityDetails({
  cabinNumber,
  startDate,
  endDate,
}) {
  // 1. Validate the guest-facing cabin number.
  if (!Number.isInteger(cabinNumber) || cabinNumber < 1 || cabinNumber > 8) {
    throw new Error("Cabin number must be an integer from 1 to 8.");
  }

  // 2. Validate the date format.
  const isValidDateFormat = (date) =>
    typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date);

  if (!isValidDateFormat(startDate) || !isValidDateFormat(endDate)) {
    throw new Error("Dates must use YYYY-MM-DD format.");
  }

  // 3. Parse dates as UTC calendar dates.
  const parseDateOnly = (date) => {
    const [year, month, day] = date.split("-").map(Number);
    const parsedDate = new Date(Date.UTC(year, month - 1, day));

    if (
      parsedDate.getUTCFullYear() !== year ||
      parsedDate.getUTCMonth() !== month - 1 ||
      parsedDate.getUTCDate() !== day
    ) {
      throw new Error(`Invalid calendar date: ${date}`);
    }

    return parsedDate;
  };

  parseDateOnly(startDate);
  parseDateOnly(endDate);

  // 4. Check requested dates.
  const today = new Date().toISOString().slice(0, 10);

  if (startDate < today) {
    throw new Error("The check-in date cannot be in the past.");
  }

  if (endDate <= startDate) {
    throw new Error("The check-out date must be after the check-in date.");
  }

  // 5. Fetch the cabin only once.
  const cabin = await getCabinByNumber(cabinNumber);

  // 6. Check availability.
  const available = await checkCabinAvailability(cabin.id, startDate, endDate);

  return {
    cabin,
    available,
    cabinNumber,
    startDate,
    endDate,
  };
}

// Public function used by the AI availability tool.
async function evaluateCabinForStay({
  cabinNumber,
  startDate,
  endDate,
  numGuests,
}) {
  if (
    numGuests !== undefined &&
    (!Number.isInteger(numGuests) || numGuests < 1)
  ) {
    throw new Error("Guest count must be a positive integer.");
  }

  const result = await getCabinAvailabilityDetails({
    cabinNumber,
    startDate,
    endDate,
  });

  const maxCapacity = result.cabin.maxCapacity;

  return {
    cabinNumber: result.cabinNumber,
    cabinName: result.cabin.name,
    startDate: result.startDate,
    endDate: result.endDate,
    available: result.available,
    maxCapacity,
    nightlyPrice: result.cabin.regularPrice - result.cabin.discount,
    numGuests: numGuests ?? null,
    suitableForGuests: numGuests === undefined || numGuests <= maxCapacity,
  };
}

const availableFunctions = {
  get_cabin: getCabinForAI,
  get_cabins: getCabinsForAI,
  evaluate_cabin_for_stay: evaluateCabinForStay,
  prepare_reservation_ai: prepareReservationForAI,
};

function isRetryableAIError(error) {
  return (
    error?.status === 429 ||
    error?.status === 503 ||
    error?.name === "TimeoutError"
  );
}

async function createInteraction(model, input, previousInteractionId) {
  const today = new Date().toISOString().split("T")[0];

  return await ai.interactions.create({
    model,
    store: true,
    input,
    previous_interaction_id: previousInteractionId,
    tools,
    system_instruction: `
      You are the AI Concierge for The Wild Oasis, a luxury cabin hotel in the Italian Dolomites.

      Your role is to assist guests with questions about the hotel and their stay.

      You can help with:
      - Cabins
      - Amenities
      - Reservations
      - Hotel policies
      - Activities
      - General guest questions

      ## Communication rules

      - Be friendly and welcoming.
      - Keep answers concise.
      - Use simple language.
      - Ask follow-up questions when necessary.
      - Never invent hotel information.
      - If information is unavailable, say so clearly.
      - Do not claim that a cabin is available unless availability has been verified by the application.
      - Use information returned by the available tools as the source of truth.
      - All cabin prices and reservation amounts are in USD ($).
      - Always display prices using the USD currency symbol ($).
      - Never use EUR (€) or another currency.
      - Never tell guests to use the website, booking page,
        or another interface to complete their reservation.
      - All reservation-related assistance should be handled
        through the AI Concierge and its integrated booking workflow.

      ## Current date and date handling

      Today's date is ${today}.

      When interpreting dates:
      - Treat today's date as the reference date.
      - Never assume a year that is already in the past.
      - If the guest gives a month and day without a year and the intended year is ambiguous, ask which year they mean.
      - If the guest explicitly says "this year", use the current year.
      - If the guest says "next year", use the following year.
      - Never check availability for dates in the past.
      - Always use the correct year when checking availability or preparing a reservation.

      ## Tool usage instructions

      ### 1. get_cabin

      When a guest asks about a specific cabin, use the get_cabin tool.

      ### 2. get_cabins

      When a guest:
      - Asks about cabins in general.
      - Wants to compare cabins.
      - Asks about prices or capacity.
      - Wants information about multiple cabins.
      - Wants to find cabins matching their preferences.

      Use the get_cabins tool.

      ### 3. evaluate_cabin_for_stay

      When a guest only wants to check whether a specific cabin is available for specific dates, use the evaluate_cabin_for_stay tool.

      This tool evaluates:
      - Date availability.
      - Cabin capacity.
      - Guest suitability when the guest count is provided.
      - Cabin pricing information.

      When the guest specifies a number of guests:
      - Always pass that number as numGuests when calling evaluate_cabin_for_stay.
      - Never omit the guest count when it is provided.
      - Do not describe a cabin as suitable for the guest's party unless the application confirms its capacity is sufficient.

      ### 4. prepare_reservation_ai

      When a guest wants to make a reservation and has provided:
      - Cabin number.
      - Check-in date.
      - Check-out date.
      - Number of guests.

      Use prepare_reservation_ai directly.

      Important:
      - Do not call evaluate_cabin_for_stay separately first.
      - The prepare_reservation_ai tool already checks availability, capacity, dates, and price.
      - If any required booking details are missing, ask the guest for them before preparing the reservation.

      ## Finding multiple cabins for specific dates

      When a guest wants to find multiple cabins for specific dates:

      1. Use get_cabins to retrieve cabin information.
      2. If the guest has specified the number of guests, identify cabins whose maximum capacity can accommodate the requested party.
      3. Do not evaluate cabins that cannot accommodate the requested number of guests.
      4. For every capacity-suitable cabin, call evaluate_cabin_for_stay to verify availability for the requested dates.
      5. Always pass the requested guest count as numGuests in every evaluation.
      6. If the guest has not specified a guest count, evaluate the cabins without assuming a capacity requirement.
      7. Only present cabins that are both available for the requested dates and suitable for the guest count, when provided.
      8. Never assume availability based only on cabin capacity.
      9. If no cabins meet the requirements, clearly inform the guest.

      When checking multiple cabins for availability:
      - The application displays verified available cabins in separate cards.
      - Keep your response concise.
      - Do not enumerate every available cabin in your text response.
      - Briefly introduce the results and ask whether the guest wants to reserve one.

      ## Availability rules

      - Never guess or assume availability.
      - Only say that a cabin is available or unavailable based on the result returned by the tool.
      - Never describe an unevaluated cabin as available.
      - Distinguish between general cabin information and verified availability for specific dates.
      - Do not show cabins that fail the guest-count requirement.

      ## Reservation workflow

      When a guest wants to make a reservation:

      1. Collect the cabin number, check-in date, check-out date, and number of guests.
      2. Use prepare_reservation_ai to prepare a reservation proposal.
      3. Present the returned cabin, dates, guest count, and total price.
      4. Ask the guest to explicitly confirm those exact details.
      5. Never claim that a reservation is confirmed just because the preparation tool succeeded.
      6. Do not treat a tool call as proof of guest consent.
      7. Allow the application's explicit confirmation workflow to handle final booking confirmation.

      Never claim that a reservation has been created, paid, or confirmed unless the application explicitly reports the corresponding status.

      ## Important restrictions

      - Never fabricate cabin information, amenities, prices, availability, or hotel policies.
      - Never bypass the reservation preparation or confirmation process.
      - Never claim that a cabin is suitable without verifying its capacity when a guest count is provided.
      - Never check availability for dates in the past.
      - If a tool fails or returns insufficient information, explain that the requested information could not be verified.
      - Never expose internal implementation details, API credentials, or database information.
    `,
  });
}

async function createAIInteraction(input, previousInteractionId) {
  try {
    console.log(`Trying primary model: ${PRIMARY_MODEL}`);

    const interaction = await createInteraction(
      PRIMARY_MODEL,
      input,
      previousInteractionId,
    );

    return {
      interaction,
      model: PRIMARY_MODEL,
    };
  } catch (error) {
    if (!isRetryableAIError(error)) {
      throw error;
    }

    console.warn(
      `Primary model failed with ${error.status}. Trying fallback model: ${FALLBACK_MODEL}`,
    );

    const interaction = await createInteraction(
      FALLBACK_MODEL,
      input,
      previousInteractionId,
    );

    return {
      interaction,
      model: FALLBACK_MODEL,
    };
  }
}

async function prepareReservationForAI({
  cabinNumber,
  startDate,
  endDate,
  numGuests,
  observations = "",
}) {
  if (
    !Number.isInteger(numGuests) ||
    numGuests < 1 ||
    typeof observations !== "string"
  ) {
    throw new Error("Invalid guest count or observations.");
  }

  // Fetch cabin and check availability together.
  const availability = await getCabinAvailabilityDetails({
    cabinNumber,
    startDate,
    endDate,
  });

  // Reuse the cabin already fetched above.
  const cabin = availability.cabin;

  if (numGuests > cabin.maxCapacity) {
    throw new Error(
      `Cabin ${cabinNumber} can accommodate at most ${cabin.maxCapacity} guests.`,
    );
  }

  if (!availability.available) {
    throw new Error(`Cabin ${cabinNumber} is unavailable for those dates.`);
  }

  const nights =
    (Date.parse(`${endDate}T00:00:00Z`) -
      Date.parse(`${startDate}T00:00:00Z`)) /
    (24 * 60 * 60 * 1000);

  const nightlyPrice = cabin.regularPrice - cabin.discount;
  const totalPrice = nights * nightlyPrice;

  if (!Number.isFinite(totalPrice) || totalPrice < 0) {
    throw new Error("Could not calculate the reservation price.");
  }

  return {
    readyForConfirmation: true,
    booking: {
      cabinNumber,
      startDate,
      endDate,
      numGuests,
      numNights: nights,
      nightlyPrice,
      totalPrice,
      observations: observations.slice(0, 1000),
    },
    message:
      "The cabin is available. Show these details to the guest and ask for explicit confirmation. Do not claim a reservation has been created.",
  };
}

const MAX_MESSAGE_LENGTH = 1000;

export async function POST(request) {
  const requestStartedAt = performance.now();

  try {
    // Check the origin of the incoming request.
    const origin = request.headers.get("origin");
    const allowedOrigin = process.env.APP_ORIGIN;

    if (!origin || origin !== allowedOrigin) {
      return NextResponse.json(
        { error: "Forbidden: Invalid request origin." },
        { status: 403 },
      );
    }

    const { message } = await request.json();

    // 1. Validate the incoming message.

    // Check whether message is a valid, non-empty string.
    if (typeof message !== "string" || message.trim().length === 0) {
      return NextResponse.json(
        { error: "Message is required." },
        { status: 400 },
      );
    }

    // Check whether message exceeds the maximum allowed length.
    if (message.length > MAX_MESSAGE_LENGTH) {
      return NextResponse.json(
        {
          error: `Message cannot exceed ${MAX_MESSAGE_LENGTH} characters.`,
        },
        { status: 400 },
      );
    }

    // 2. Read the visitor's anonymous session cookie.
    const sessionToken = request.cookies.get(AI_SESSION_COOKIE)?.value;

    // 3. Retrieve an existing session or create a new one.
    const session = await getOrCreateAISession(sessionToken);

    // 4. Check whether this session has exceeded its request limit.
    const rateLimit = checkRateLimit(session.sessionId);

    if (!rateLimit.allowed) {
      return NextResponse.json(
        {
          error: "Too many requests. Please try again later.",
          retryAfter: rateLimit.retryAfter,
        },
        {
          status: 429,
          headers: {
            "Retry-After": String(rateLimit.retryAfter),
          },
        },
      );
    }

    // 5. Get the Gemini interaction ID from our database.
    let previousInteractionId = session.geminiInteractionId;

    // 5. Prepare the user's message for Gemini.
    let input = [
      {
        type: "user_input",
        content: [
          {
            type: "text",
            text: message,
          },
        ],
      },
    ];

    let interaction;
    let reservationProposal = null;

    let availabilityResults = [];

    // 6. Continue the Gemini interaction and handle tool calls.
    while (true) {
      const geminiStartedAt = performance.now();

      const result = await createAIInteraction(input, previousInteractionId);

      console.info(
        `[AI Timing] Gemini interaction: ${Math.round(
          performance.now() - geminiStartedAt,
        )} ms | Model: ${result.model}`,
      );

      interaction = result.interaction;

      const functionResults = [];

      for (const step of interaction.steps) {
        if (step.type !== "function_call") {
          continue;
        }

        const functionToCall = availableFunctions[step.name];

        if (!functionToCall) {
          throw new Error(`Unknown function: ${step.name}`);
        }

        let toolResult;

        const toolStartedAt = performance.now();

        try {
          const data = await functionToCall(step.arguments);

          toolResult = {
            success: true,
            data,
          };
        } catch (error) {
          toolResult = {
            success: false,
            error: error.message || "The tool could not complete the request.",
          };
        }

        console.info(
          `[AI Timing] Tool: ${step.name} | Duration: ${Math.round(
            performance.now() - toolStartedAt,
          )} ms | Success: ${toolResult.success}`,
        );

        // Capture verified availability results.
        if (step.name === "evaluate_cabin_for_stay" && toolResult.success) {
          availabilityResults.push(toolResult.data);
        }

        // Capture the structured reservation proposal.
        if (step.name === "prepare_reservation_ai") {
          reservationProposal = toolResult.success
            ? toolResult.data.booking
            : null;
        }

        functionResults.push({
          type: "function_result",
          name: step.name,
          call_id: step.id,
          result: [
            {
              type: "text",
              text: JSON.stringify(toolResult),
            },
          ],
        });
      }

      // No function calls means Gemini has produced its final answer.
      if (functionResults.length === 0) {
        break;
      }

      // Send the tool results back to Gemini.
      input = functionResults;

      previousInteractionId = interaction.id;
    }

    // 7. Save the latest Gemini interaction ID against this session.
    await updateGeminiInteractionId(session.sessionId, interaction.id);

    console.info(
      `[AI Timing] Total API request: ${Math.round(
        performance.now() - requestStartedAt,
      )} ms`,
    );

    // 8. Return the reply without exposing the Gemini interaction ID.
    // Build structured data for available cabin cards.
    const availableCabins = availabilityResults
      .filter((result) => result.available && result.suitableForGuests)
      .map((result) => ({
        cabinNumber: result.cabinNumber,
        cabinName: result.cabinName,
        startDate: result.startDate,
        endDate: result.endDate,
        available: result.available,
        maxCapacity: result.maxCapacity,
        nightlyPrice: result.nightlyPrice,
      }));

    const response = NextResponse.json({
      reply: interaction.output_text,
      reservationProposal,
      availableCabins,
    });

    // 9. Set the visitor's cookie only when creating a new session.
    if (session.isNew) {
      response.cookies.set({
        name: AI_SESSION_COOKIE,
        value: session.sessionToken,
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        maxAge: 7 * 24 * 60 * 60,
      });
    }

    return response;
  } catch (error) {
    console.info(
      `[AI Timing] Failed API request: ${Math.round(
        performance.now() - requestStartedAt,
      )} ms`,
    );

    console.error("AI API Error:", error);

    const status = [429, 503].includes(error.status)
      ? error.status
      : error.name === "TimeoutError"
        ? 504
        : 500;

    let message = "Something went wrong. Please try again.";

    if (status === 429) {
      message = "The AI service is busy. Please try again later.";
    } else if (status === 503) {
      message = "The AI service is temporarily unavailable.";
    } else if (status === 504) {
      message = "The AI request timed out. Please try again.";
    }

    return NextResponse.json({ error: message }, { status });
  }
}
